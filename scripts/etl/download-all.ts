// Step 5a: download every dataset registered in sources.ts.
// Order:
//   1. Run reachability check first; if anything fails, exit 1 without downloading.
//   2. For each source: download (skipping if already present), then validate
//      against sizeRangeMB / featureRange.
//   3. Print a final summary table.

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

async function ingestArcGis(src: Extract<Source, { kind: "arcgis_query" }>): Promise<RowResult> {
  const dest = path.join(RAW_DIR, src.savedAs);
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  if (await pathExists(dest)) {
    const st = await fsp.stat(dest);
    if (st.size > 0) {
      process.stderr.write(`  [skip] ${dest} already exists (${formatBytes(st.size)})\n`);
      const features = await countOrParseGeojson(dest);
      return verifyRanges(src, st.size, features);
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
  });

  await fsp.writeFile(dest, JSON.stringify(fc));
  const bytes = await fileSize(dest);
  return verifyRanges(src, bytes, fc.features.length);
}

async function ingestStatic(src: Extract<Source, { kind: "static_zip" | "static_geojson" }>): Promise<RowResult> {
  const dest = path.join(RAW_DIR, src.savedAs);
  await downloadFile(src.url, dest);

  if (src.kind === "static_zip") {
    const extractDir = path.join(
      path.dirname(dest),
      path.basename(dest, path.extname(dest)),
    );
    process.stderr.write(`  unzip ${path.basename(dest)} -> ${extractDir}\n`);
    await unzipTo(dest, extractDir);
  }

  const bytes = await fileSize(dest);

  // For static_geojson, try to count features. For zip, leave as null —
  // we'll inspect after extraction in 5b.
  let features: number | null = null;
  if (src.kind === "static_geojson") {
    features = await countOrParseGeojson(dest);
  }

  return verifyStaticRanges(src, bytes, features);
}

function verifyRanges(
  src: Extract<Source, { kind: "arcgis_query" }>,
  bytes: number,
  features: number,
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
  // Exceeding the max bound is treated as failed per the user's spec
  // ("abort and warn — probably means the bbox or filter didn't apply").
  // Under-min stays a soft "warn" because that just means upstream has
  // less than we estimated.
  const status: "ok" | "warn" | "failed" = (overMax || featOver)
    ? "failed"
    : (underMin || featUnder)
      ? "warn"
      : "ok";
  return { id: src.id, status, bytes, features, notes: notes.join("; ") };
}

function verifyStaticRanges(
  src: Extract<Source, { kind: "static_zip" | "static_geojson" }>,
  bytes: number,
  features: number | null,
): RowResult {
  const mb = bytesToMB(bytes);
  const overMax = mb > src.sizeRangeMB.max;
  const underMin = mb < src.sizeRangeMB.min;
  const notes: string[] = [];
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

async function main(): Promise<void> {
  console.log("Step 5a: download spatial ETL sources\n");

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
  for (const src of SOURCES) {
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
