// Pre-flight reachability check for the ETL sources defined in sources.ts.
// Does NOT download. Exits 1 if any source is unreachable so downstream
// pipelines / the operator can surface failures before a long run.

import { SOURCES, type Source } from "./sources";
import { probeArcGis, probeStatic } from "./lib";

interface CheckResult {
  id: string;
  label: string;
  ok: boolean;
  status: number;
  detail: string;
}

async function checkOne(src: Source): Promise<CheckResult> {
  if (src.kind === "arcgis_query") {
    const r = await probeArcGis(src.endpoint, src.where);
    return {
      id: src.id,
      label: src.label,
      ok: r.ok,
      status: r.status,
      detail: r.ok
        ? `count=${r.count ?? "?"}`
        : (r.error ?? `HTTP ${r.status}`),
    };
  }
  const r = await probeStatic(src.url);
  return {
    id: src.id,
    label: src.label,
    ok: r.ok,
    status: r.status,
    detail: r.ok ? `size=${r.size ?? "?"}` : (r.error ?? `HTTP ${r.status}`),
  };
}

export async function runReachabilityCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const src of SOURCES) {
    process.stdout.write(`  ${src.id.padEnd(20)} ... `);
    const r = await checkOne(src);
    results.push(r);
    process.stdout.write(
      `${r.ok ? "OK  " : "FAIL"}  status=${String(r.status).padEnd(3)}  ${r.detail}\n`,
    );
  }
  return results;
}

export function printSummary(results: CheckResult[]): void {
  console.log("\nSummary:");
  for (const r of results) {
    const tag = r.ok ? "[OK]  " : "[FAIL]";
    console.log(`  ${tag} ${r.id.padEnd(20)} ${r.label}`);
    if (!r.ok) console.log(`         ${r.detail}`);
  }
}

async function main(): Promise<void> {
  console.log("ETL source reachability check\n");
  const results = await runReachabilityCheck();
  printSummary(results);
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.error(
      `\n${failed.length} source(s) unreachable. STOP — surface to operator before downloading.`,
    );
    process.exit(1);
  }
  console.log("\nAll sources reachable.");
}

if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
