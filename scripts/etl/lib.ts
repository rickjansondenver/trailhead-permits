// Shared helpers for the spatial ETL.
// Cross-platform (Windows / macOS / Linux) — no shell-specific code.
// External commands (ogr2ogr, ogrinfo) are invoked via spawn with shell:false.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import AdmZip from "adm-zip";

export interface DownloadOpts {
  force?: boolean;       // re-download even if dest exists with size > 0
  resume?: boolean;      // attempt HTTP Range resume from current size
  acceptRanges?: boolean; // hint that server probably supports Range
}

export interface DownloadResult {
  bytes: number;
  resumed: boolean;
  skipped: boolean;
}

/**
 * Stream-download a URL to destPath. Follows redirects (default fetch behaviour).
 *
 * Atomic: writes to "${destPath}.download" and renames on success. The dest
 * file's existence implies a complete prior download. A network drop mid-stream
 * leaves only the .download temp file, which we resume from on the next run via
 * Range: bytes=N-. If the server replies 200 instead of 206, we restart from 0.
 *
 * Skips when destPath already exists and size > 0 unless opts.force is true.
 */
export async function downloadFile(
  url: string,
  destPath: string,
  opts: DownloadOpts = {},
): Promise<DownloadResult> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const tempPath = destPath + ".download";

  let existingSize = 0;
  try {
    const st = await fsp.stat(destPath);
    if (st.isFile() && st.size > 0) existingSize = st.size;
  } catch {
    // dest not present — normal
  }

  if (existingSize > 0 && !opts.force) {
    process.stderr.write(
      `[skip] ${path.basename(destPath)} (${formatBytes(existingSize)} already present; use force:true to re-download)\n`,
    );
    return { bytes: existingSize, resumed: false, skipped: true };
  }

  // If we're forcing, drop any leftover temp file so we start fresh.
  if (opts.force) {
    await fsp.rm(tempPath, { force: true });
  }

  let partialSize = 0;
  try {
    const st = await fsp.stat(tempPath);
    if (st.isFile() && st.size > 0) partialSize = st.size;
  } catch {
    // no partial — fine
  }

  const headers: Record<string, string> = {
    "User-Agent": "trailhead-permits/0.1 (+etl)",
    Accept: "*/*",
  };
  if (partialSize > 0) {
    headers["Range"] = `bytes=${partialSize}-`;
    process.stderr.write(`  resuming ${path.basename(destPath)} from ${formatBytes(partialSize)}\n`);
  }

  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok && res.status !== 206) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }

  const resumed = res.status === 206;
  if (!resumed && partialSize > 0) {
    process.stderr.write(`  [warn] server returned 200 not 206; restarting download from 0\n`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  const remainingBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : null;
  const startBytes = resumed ? partialSize : 0;
  const totalBytes = remainingBytes != null ? startBytes + remainingBytes : null;

  if (!res.body) throw new Error(`Empty response body for ${url}`);

  const writeFlags = resumed ? "a" : "w";
  const stream = fs.createWriteStream(tempPath, { flags: writeFlags });

  let downloaded = 0;
  let lastTick = Date.now();

  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (!stream.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => stream.once("drain", () => resolve()));
        }
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastTick > 1000) {
          const total = startBytes + downloaded;
          const pct = totalBytes ? `${Math.round((total / totalBytes) * 100)}%` : "?%";
          process.stderr.write(
            `\r  ${path.basename(destPath)}: ${formatBytes(total)}${totalBytes ? `/${formatBytes(totalBytes)}` : ""} ${pct}   `,
          );
          lastTick = now;
        }
      }
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      stream.end(() => resolve());
      stream.on("error", reject);
    });
    process.stderr.write("\n");
  }

  // Atomic rename of the completed temp file into destPath. From this point
  // on, destPath's mere existence means "complete".
  await fsp.rename(tempPath, destPath);
  const finalSt = await fsp.stat(destPath);
  return { bytes: finalSt.size, resumed, skipped: false };
}

/**
 * Extract a zip into destDir. Returns absolute paths of extracted files.
 */
export async function unzipTo(zipPath: string, destDir: string): Promise<string[]> {
  await fsp.mkdir(destDir, { recursive: true });
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(destDir, /* overwrite */ true);
  return zip
    .getEntries()
    .filter((e) => !e.isDirectory)
    .map((e) => path.join(destDir, e.entryName));
}

interface RunProcOpts {
  /** Stream stdout/stderr through to the parent process in real time. */
  stream?: boolean;
  /** Extra env vars (merged onto process.env) — useful for libpq PGPASSWORD. */
  env?: Record<string, string>;
  /** When stream is true, redact these substrings from the printed command line. */
  redact?: string[];
  /**
   * Cancellation signal. On abort, the child receives SIGTERM, escalating to
   * SIGKILL after 5 s if still alive. The returned promise rejects with an
   * error noting the cancellation.
   */
  signal?: AbortSignal;
}

/**
 * Run ogr2ogr with the given args (no shell). Logs the exact command.
 * Throws on non-zero exit.
 */
export async function runOgr2Ogr(
  args: string[],
  opts: RunProcOpts = {},
): Promise<{ stdout: string; stderr: string }> {
  return runProcess("ogr2ogr", args, opts);
}

/**
 * Run ogrinfo with the given args (no shell). Logs the exact command.
 */
export async function runOgrInfo(
  args: string[],
  opts: RunProcOpts = {},
): Promise<{ stdout: string; stderr: string }> {
  return runProcess("ogrinfo", args, opts);
}

async function runProcess(
  cmd: string,
  args: string[],
  opts: RunProcOpts = {},
): Promise<{ stdout: string; stderr: string }> {
  let printable = `${cmd} ${args.map((a) => (/\s|"/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;
  for (const r of opts.redact ?? []) {
    if (r) printable = printable.split(r).join("***");
  }
  process.stderr.write(`  $ ${printable}\n`);

  const env = opts.env ? { ...process.env, ...opts.env } : process.env;

  return await new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { shell: false, env });
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let killTimer: NodeJS.Timeout | null = null;

    const onAbort = () => {
      aborted = true;
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      killTimer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      }, 5000);
      killTimer.unref();
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    proc.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (opts.stream) process.stdout.write(d);
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (opts.stream) process.stderr.write(d);
    });
    proc.on("error", (err) => {
      if (killTimer) clearTimeout(killTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    proc.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      if (aborted) {
        reject(new Error(`${cmd} aborted (signal); exit code ${code}`));
      } else if (code !== 0) {
        reject(new Error(`${cmd} exited ${code}\n${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/**
 * Use `ogrinfo -ro -al -so` to get a summary; parse "Feature Count: N".
 * Works for shapefiles, GeoJSON, GeoPackages, and other OGR formats.
 */
export async function countShapefileFeatures(filePath: string): Promise<number> {
  const { stdout } = await runOgrInfo(["-ro", "-al", "-so", filePath]);
  const m = stdout.match(/Feature Count:\s*(\d+)/);
  if (!m) {
    throw new Error(`Could not parse feature count from ogrinfo output for ${filePath}`);
  }
  return parseInt(m[1], 10);
}

/**
 * Reachability probe: ArcGIS query endpoints support returnCountOnly=true,
 * which is a tiny request — perfect for pre-flight. Returns the count if
 * the endpoint responded with a usable JSON shape.
 */
export async function probeArcGis(
  endpoint: string,
  where: string,
): Promise<{ ok: boolean; status: number; count?: number; error?: string }> {
  const url = `${endpoint}?where=${encodeURIComponent(where)}&returnCountOnly=true&f=json`;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "trailhead-permits/0.1 (+etl)" },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as { count?: number; error?: { code?: number; message?: string } };
    if (json.error) {
      return {
        ok: false,
        status: res.status,
        error: `ArcGIS error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"}`,
      };
    }
    return { ok: true, status: res.status, count: json.count };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Reachability probe for static files. HEAD first; if the server rejects HEAD
 * (some CDNs return 405), fall back to a 1-byte ranged GET.
 */
export async function probeStatic(url: string): Promise<{ ok: boolean; status: number; size?: string; error?: string }> {
  const headers: Record<string, string> = {
    "User-Agent": "trailhead-permits/0.1 (+etl)",
    Accept: "*/*",
  };
  try {
    let res = await fetch(url, { method: "HEAD", redirect: "follow", headers });
    if (!res.ok && (res.status === 405 || res.status === 403 || res.status === 501)) {
      res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        headers: { ...headers, Range: "bytes=0-0" },
      });
    }
    if (!res.ok && res.status !== 206) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const size =
      res.headers.get("content-length") ??
      res.headers.get("content-range") ??
      undefined;
    return { ok: true, status: res.status, size };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Result of one paged-query attempt.
 *   - "ok": page returned features (possibly empty)
 *   - "transient": 5xx / ArcGIS error code 500 / network — retryable
 *   - "fatal": 4xx other than 5xx — not retried
 */
type PageOutcome =
  | { kind: "ok"; features: unknown[]; exceeded: boolean }
  | { kind: "transient"; reason: string }
  | { kind: "fatal"; reason: string };

interface ArcGisFetchArgs {
  endpoint: string;
  where: string;
  bbox?: [number, number, number, number]; // [west, south, east, north] WGS84
  outFields: string;
  outSR: number;
  pageSize: number;
  label: string;

  // Resilient mode (optional). If retryOn5xx is unset/false, behaviour matches
  // the original simple fetcher: 5xx throws.
  retryOn5xx?: boolean;
  retryCount?: number;
  retryBackoffMs?: number[];
  continueOnPageFailure?: boolean;
  logFailedOffsetsPath?: string;
  secondPassFailedOffsets?: boolean;
}

function buildPageUrl(args: ArcGisFetchArgs, offset: number): string {
  const params = new URLSearchParams({
    where: args.where,
    outFields: args.outFields,
    outSR: String(args.outSR),
    f: "geojson",
    returnGeometry: "true",
    resultOffset: String(offset),
    resultRecordCount: String(args.pageSize),
  });
  if (args.bbox) {
    const [w, s, e, n] = args.bbox;
    params.set("geometry", `${w},${s},${e},${n}`);
    params.set("geometryType", "esriGeometryEnvelope");
    params.set("inSR", "4326");
    params.set("spatialRel", "esriSpatialRelIntersects");
  }
  return `${args.endpoint}?${params.toString()}`;
}

async function fetchOnePageOnce(args: ArcGisFetchArgs, offset: number): Promise<PageOutcome> {
  const url = buildPageUrl(args, offset);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "trailhead-permits/0.1 (+etl)" },
    });
  } catch (e) {
    return { kind: "transient", reason: `fetch threw: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (res.status >= 500) {
    return { kind: "transient", reason: `HTTP ${res.status}` };
  }
  if (!res.ok) {
    return { kind: "fatal", reason: `HTTP ${res.status}` };
  }
  let json: any;
  try {
    json = await res.json();
  } catch (e) {
    return { kind: "transient", reason: `json parse: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (json.error) {
    const code = Number(json.error.code ?? 0);
    const reason = `ArcGIS error ${code}: ${json.error.message ?? ""}`;
    if (code >= 500 || code === 0) return { kind: "transient", reason };
    return { kind: "fatal", reason };
  }
  const batch = (json.features ?? []) as unknown[];
  const exceeded =
    json.exceededTransferLimit === true ||
    json.properties?.exceededTransferLimit === true;
  return { kind: "ok", features: batch, exceeded };
}

async function fetchOnePageWithRetry(args: ArcGisFetchArgs, offset: number): Promise<PageOutcome> {
  const retries = args.retryOn5xx ? (args.retryCount ?? 0) : 0;
  const backoff = args.retryBackoffMs ?? [1000, 4000, 16000];
  let lastReason = "no-attempt";
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = await fetchOnePageOnce(args, offset);
    if (r.kind === "ok") return r;
    if (r.kind === "fatal") return r;
    lastReason = r.reason;
    if (attempt < retries) {
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 1000;
      process.stderr.write(
        `    ${args.label}: offset=${offset} ${r.reason} — retrying in ${delay}ms (attempt ${attempt + 1}/${retries})\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return { kind: "transient", reason: `retries exhausted: ${lastReason}` };
}

/**
 * Page through an ArcGIS REST query endpoint, return all features as a single
 * GeoJSON FeatureCollection. Logs page boundaries.
 *
 * In simple mode (no retry flags), throws on 5xx — preserving the original
 * fail-fast behaviour for endpoints that work cleanly.
 *
 * In resilient mode (retryOn5xx=true), each page is retried with exponential
 * backoff; offsets that still fail are logged and the loop continues. After
 * the main loop, if secondPassFailedOffsets is enabled, those offsets are
 * retried once more. Final failed offsets (if any) are written to
 * logFailedOffsetsPath and returned in the result.
 */
export async function fetchArcGisAllPages(
  args: ArcGisFetchArgs,
): Promise<{ type: "FeatureCollection"; features: unknown[]; failedOffsets: number[] }> {
  const features: unknown[] = [];
  const failedOffsets: number[] = [];
  let offset = 0;
  const HARD_CAP = 10_000_000;
  const resilient = args.retryOn5xx === true;

  // ----- Main pass -----
  while (offset < HARD_CAP) {
    const r = await fetchOnePageWithRetry(args, offset);

    if (r.kind === "fatal") {
      // 4xx is never retried — no point continuing.
      throw new Error(`fatal at offset=${offset}: ${r.reason}`);
    }
    if (r.kind === "transient") {
      // Retries exhausted on this page.
      if (resilient && args.continueOnPageFailure) {
        process.stderr.write(
          `    ${args.label}: offset=${offset} FAILED after retries (${r.reason}) — recording and continuing\n`,
        );
        failedOffsets.push(offset);
        offset += args.pageSize;
        continue;
      }
      throw new Error(`HTTP/ArcGIS failure at offset=${offset}: ${r.reason}`);
    }

    // Success.
    features.push(...r.features);
    process.stderr.write(
      `    ${args.label}: page offset=${offset} got=${r.features.length} total=${features.length}\n`,
    );

    if (r.features.length === 0) break;
    if (r.features.length < args.pageSize && !r.exceeded) break;
    offset += r.features.length;
  }

  // ----- Second pass on failed offsets -----
  const stillFailed: number[] = [];
  if (resilient && args.secondPassFailedOffsets && failedOffsets.length > 0) {
    process.stderr.write(
      `    ${args.label}: SECOND PASS — retrying ${failedOffsets.length} failed offset(s)\n`,
    );
    for (const o of failedOffsets) {
      const r = await fetchOnePageWithRetry(args, o);
      if (r.kind === "ok") {
        features.push(...r.features);
        process.stderr.write(
          `    ${args.label}: 2nd-pass offset=${o} got=${r.features.length} total=${features.length}\n`,
        );
      } else {
        process.stderr.write(
          `    ${args.label}: 2nd-pass offset=${o} STILL FAILED (${r.kind === "transient" ? r.reason : r.reason})\n`,
        );
        stillFailed.push(o);
      }
    }
  } else if (resilient) {
    // Resilient mode without 2nd pass — keep first-pass failures as final.
    stillFailed.push(...failedOffsets);
  }

  // ----- Persist final failed offsets (if any) -----
  if (resilient && args.logFailedOffsetsPath && stillFailed.length > 0) {
    await fsp.mkdir(path.dirname(args.logFailedOffsetsPath), { recursive: true });
    const lines = stillFailed.map((o) => String(o)).join("\n") + "\n";
    await fsp.writeFile(args.logFailedOffsetsPath, lines, "utf8");
    process.stderr.write(
      `    ${args.label}: wrote ${stillFailed.length} failed offset(s) to ${args.logFailedOffsetsPath}\n`,
    );
  }

  return { type: "FeatureCollection", features, failedOffsets: stillFailed };
}

export async function fileSize(p: string): Promise<number> {
  const st = await fsp.stat(p);
  return st.size;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

export function bytesToMB(b: number): number {
  return b / (1024 * 1024);
}

export function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
