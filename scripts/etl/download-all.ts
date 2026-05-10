// Step 5a: download every dataset registered in sources.ts.
// Order:
//   1. Run reachability check first; if anything fails, exit 1 without downloading.
//   2. For each source: download (skipping if already present), then validate
//      against sizeRangeMB / featureRange.
//   3. Print a final summary table.
//
// Flags:
//   --only=<id>[,<id>...]   only download the listed source IDs

import path from "node:path";
import fsp from "node:fs/promises";
import { SOURCES, RAW_DIR, type Source } from "./sources";
import {
  downloadFile,
  unzipTo,
  fetchArcGisAllPages,
  countShapefileFeatures,
  fileSize,
  bytesToMB,
  pathExists,
  formatBytes,
} from "./lib";
import { runReachabilityCheck, printSummary } from "./check-sources";

interface RowResult {
  id: string;
  status: "ok" | "warn" | "failed";
  bytes: number;
  features: number | null;
  notes: string;
}

function parseOnlyFlag(): Set<string> | null {
  const flag = process.argv.find((a) => a.startsWith("--only="));
  if (!flag) return null;
  const ids = flag.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean);
  return new Set(ids);
}

async function ingestArcGis(src: Extract<Source, { kind: "arcgis_query" }>): Promise<RowResult> {
  const dest = path.join(RAW_DIR, src.savedAs);
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  if (await pathExists(dest)) {
    const st = await fsp.stat(dest);
    if (st.size > 0) {
      process.stderr.write(`  [skip] ${dest} already exists (${formatBytes(st.size)})\n`);
      const features = await countOrParseGeojson(dest);
      return verifyRanges(src, st.size, features, []);
    }
  }

  const fc = await fetchArcGisAllPages({
    endpoint: src.endpoint,
    where: src.where,
    bbox: src.bbox,
    outFields: src.outFields,
    outSR: src.outSR,
    pageSize: src.pageSize,
    label: src.id,
    retryOn5xx: src.retryOn5xx,
    retryCount: src.retryCount,
    retryBackoffMs: src.retryBackoffMs,
    continueOnPageFailure: src.continueOnPageFailure,
    logFailedOffsetsPath: src.logFailedOffsetsPath,
    secondPassFailedOffsets: src.secondPassFailedOffsets,
  });

  await fsp.writeFile(dest, JSON.stringify(fc));
  const bytes = await fileSize(dest);
  return verifyRanges(src, bytes, fc.features.length, fc.failedOffsets);
}

async function ingestStatic(src: Extract<Source, { kind: "static_zip" | "static_geojson" }>): Promise<RowResult> {
  const dest = path.join(RAW_DIR, src.savedAs);
  await downloadFile(src.url, dest);

  let features: number | null = null;
  const noteParts: string[] = [];

  if (src.kind === "static_zip") {
    const extractDir = path.join(
      path.dirname(dest),
      path.basename(dest, path.extname(dest)),
    );
    process.stderr.write(`  unzip ${path.basename(dest)} -> ${extractDir}\n`);
    const extracted = await unzipTo(dest, extractDir);

    // Detect shapefile-zip: any .shp inside the archive.
    const shpFiles = extracted.filter((f) => /\.shp$/i.test(f));
    if (shpFiles.length > 0) {
      // Verify required sidecars for each .shp; missing any is fatal.
      const required = [".shx", ".dbf", ".prj"] as const;
      for (const shp of shpFiles) {
        const base = shp.replace(/\.shp$/i, "");
        for (const ext of required) {
          // Sidecars may have any case on disk (e.g. .SHX from older zips).
          const exists =
            (await pathExists(base + ext)) ||
            (await pathExists(base + ext.toUpperCase()));
          if (!exists) {
            throw new Error(`shapefile ${path.basename(shp)} missing required sidecar ${ext}`);
          }
        }
      }
      // Count features on the first .shp (we expect one per zip in our use case).
      try {
        features = await countShapefileFeatures(shpFiles[0]);
      } catch (e) {
        noteParts.push(
          `feature count failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      noteParts.push(`shp=${path.basename(shpFiles[0])}`);
    }
    // Otherwise it's a gdb-zip or similar — leave features=null, count happens in 5b.
  } else if (src.kind === "static_geojson") {
    features = await countOrParseGeojson(dest);
  }

  const bytes = await fileSize(dest);
  return verifyStaticRanges(src, bytes, features, noteParts);
}

function verifyRanges(
  src: Extract<Source, { kind: "arcgis_query" }>,
  bytes: number,
  features: number,
  failedOffsets: number[],
): RowResult {
  const mb = bytesToMB(bytes);
  const overMax = mb > src.sizeRangeMB.max;
  const underMin = mb < src.sizeRangeMB.min;
  const featOver = features > src.featureRange.max;
  const featUnder = features < src.featureRange.min;
  const notes: string[] = [];
  if (overMax) notes.push(`size ${mb.toFixed(1)} MB > max ${src.sizeRangeMB.max} (likely bbox/filter didn't apply)`);
  else if (underMin) notes.push(`size ${mb.toFixed(1)} MB < min ${src.sizeRangeMB.min}`);
  if (featOver) notes.push(`features ${features} > max ${src.featureRange.max}`);
  else if (featUnder) notes.push(`features ${features} < min ${src.featureRange.min}`);
  if (failedOffsets.length > 0) {
    notes.push(
      `${failedOffsets.length} page offset(s) still failed after second pass: [${failedOffsets.slice(0, 5).join(",")}${failedOffsets.length > 5 ? ",…" : ""}]`,
    );
  }
  // Range-violations and a fully-empty paginate are failures. Failed offsets
  // are surfaced as warnings — partial data is still useful.
  const status: "ok" | "warn" | "failed" = (overMax || featOver)
    ? "failed"
    : (underMin || featUnder || failedOffsets.length > 0)
      ? "warn"
      : "ok";
  return { id: src.id, status, bytes, features, notes: notes.join("; ") };
}

function verifyStaticRanges(
  src: Extract<Source, { kind: "static_zip" | "static_geojson" }>,
  bytes: number,
  features: number | null,
  extraNotes: string[],
): RowResult {
  const mb = bytesToMB(bytes);
  const overMax = mb > src.sizeRangeMB.max;
  const underMin = mb < src.sizeRangeMB.min;
  const notes: string[] = [...extraNotes];
  if (overMax) notes.push(`size ${mb.toFixed(1)} MB > max ${src.sizeRangeMB.max}`);
  else if (underMin) notes.push(`size ${mb.toFixed(1)} MB < min ${src.sizeRangeMB.min}`);
  const status: "ok" | "warn" | "failed" = overMax ? "failed" : underMin ? "warn" : "ok";
  return { id: src.id, status, bytes, features, notes: notes.join("; ") };
}

async function countOrParseGeojson(p: string): Promise<number> {
  try {
    return await countShapefileFeatures(p);
  } catch {
    // Fallback: parse JSON. Cheaper than ogrinfo on small files anyway.
    const txt = await fsp.readFile(p, "utf8");
    const fc = JSON.parse(txt) as { features?: unknown[] };
    return fc.features?.length ?? 0;
  }
}

function printResults(results: RowResult[]): void {
  console.log("\n=== Final summary ===");
  console.log(
    "id".padEnd(22) +
      "status".padEnd(8) +
      "size (MB)".padEnd(12) +
      "features".padEnd(12) +
      "notes",
  );
  console.log("-".repeat(80));
  for (const r of results) {
    console.log(
      r.id.padEnd(22) +
        r.status.padEnd(8) +
        bytesToMB(r.bytes).toFixed(1).padEnd(12) +
        (r.features === null ? "n/a (zip)" : String(r.features)).padEnd(12) +
        r.notes,
    );
  }
}

// Inventory-only check for sources not selected by --only: report on-disk state.
async function inventoryOnly(src: Source): Promise<RowResult> {
  const dest = path.join(RAW_DIR, src.savedAs);
  if (!(await pathExists(dest))) {
    return { id: src.id, status: "warn", bytes: 0, features: null, notes: "skipped (--only) and not on disk" };
  }
  const bytes = await fileSize(dest);
  let features: number | null = null;
  if (src.kind === "arcgis_query" || src.kind === "static_geojson") {
    try {
      features = await countOrParseGeojson(dest);
    } catch {
      // tolerate count failure on inventory
    }
  } else if (src.kind === "static_zip") {
    // Try to find a .shp under the sibling extract dir for a feature count.
    const extractDir = path.join(
      path.dirname(dest),
      path.basename(dest, path.extname(dest)),
    );
    try {
      const entries = await fsp.readdir(extractDir, { recursive: true } as any) as string[];
      const shp = entries.find((e) => /\.shp$/i.test(e));
      if (shp) features = await countShapefileFeatures(path.join(extractDir, shp));
    } catch {
      // no extract dir or no shp: leave features null
    }
  }
  return {
    id: src.id,
    status: "ok",
    bytes,
    features,
    notes: "on-disk (skipped by --only)",
  };
}

async function main(): Promise<void> {
  const onlyIds = parseOnlyFlag();
  const targets = onlyIds
    ? SOURCES.filter((s) => onlyIds.has(s.id))
    : SOURCES;

  if (onlyIds) {
    const known = new Set(SOURCES.map((s) => s.id));
    const unknown = [...onlyIds].filter((id) => !known.has(id as any));
    if (unknown.length > 0) {
      console.warn(
        `[warn] --only references unknown source id(s): ${unknown.join(", ")} (will be skipped)`,
      );
    }
    if (targets.length === 0) {
      console.error("--only matched no sources. Exiting.");
      process.exit(1);
    }
    console.log(`Step 5a: targeted download (--only=${[...onlyIds].join(",")})\n`);
  } else {
    console.log("Step 5a: download spatial ETL sources\n");
  }

  console.log("Phase 1: reachability pre-flight\n");
  const checks = await runReachabilityCheck();
  printSummary(checks);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    console.error(
      `\nReachability failed for ${failed.length} source(s). Aborting before any download.`,
    );
    process.exit(1);
  }

  console.log("\nPhase 2: download + validate\n");

  const results: RowResult[] = [];
  // Iterate ALL sources so the summary covers them; only download those in `targets`.
  for (const src of SOURCES) {
    const isTarget = targets.includes(src);
    if (!isTarget) {
      const r = await inventoryOnly(src);
      results.push(r);
      continue;
    }
    console.log(`\n--- ${src.id} :: ${src.label} ---`);
    try {
      const r =
        src.kind === "arcgis_query"
          ? await ingestArcGis(src)
          : await ingestStatic(src);
      results.push(r);
      console.log(
        `  ${r.status.toUpperCase()}  size=${formatBytes(r.bytes)}  features=${r.features ?? "n/a"}${r.notes ? `  (${r.notes})` : ""}`,
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`  FAILED: ${msg}`);
      results.push({ id: src.id, status: "failed", bytes: 0, features: 0, notes: msg });
    }
  }

  printResults(results);

  const anyFailed = results.some((r) => r.status === "failed");
  if (anyFailed) process.exit(1);
}

if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
