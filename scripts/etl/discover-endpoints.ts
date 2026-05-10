// Read-only discovery probes for the ETL sources that failed reachability.
// No downloads, no writes to sources.ts. Just hits service catalogs and
// prints what's actually live so we can update sources.ts in one targeted edit.

interface JsonResult {
  ok: boolean;
  status: number;
  json?: any;
  error?: string;
}

async function getJson(url: string): Promise<JsonResult> {
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "trailhead-permits/0.1 (+etl-discovery)",
      },
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const json = await res.json();
    return { ok: true, status: res.status, json };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

interface Finding {
  source: string;
  oldUrl: string;
  newUrl: string;
  confidence: "high" | "medium" | "low";
  notes: string;
}

const findings: Finding[] = [];

function header(title: string): void {
  console.log("\n" + "=".repeat(70));
  console.log(title);
  console.log("=".repeat(70));
}

function describeLayerFields(fields: { name: string; type?: string; alias?: string }[]): string {
  const compact = fields.map((f) => `${f.name}${f.type ? `:${f.type.replace(/^esriFieldType/, "")}` : ""}`);
  return compact.join(", ");
}

// =====================================================================
// PROBE 1 — BLM National SMA
// =====================================================================
async function probeBlmSma(): Promise<void> {
  header("PROBE 1: BLM National SMA — list /lands and find SMA polygon service");
  const catalogUrl = "https://gis.blm.gov/arcgis/rest/services/lands?f=json";
  console.log(`GET ${catalogUrl}`);
  const r = await getJson(catalogUrl);
  if (!r.ok) {
    console.log(`  FAIL ${r.status} ${r.error ?? ""}`);
    findings.push({
      source: "blm_sma",
      oldUrl: "https://gis.blm.gov/arcgis/rest/services/lands/BLM_Natl_SMA_LimitedFee/MapServer/0/query",
      newUrl: "(catalog unreachable)",
      confidence: "low",
      notes: `lands catalog: ${r.error ?? "HTTP " + r.status}`,
    });
    return;
  }

  const services = (r.json.services ?? []) as { name: string; type: string }[];
  console.log(`  ${services.length} services in /lands:`);
  for (const s of services) console.log(`    - [${s.type}] ${s.name}`);

  const re = /SMA|Surface_Management|Public_Land|admin/i;
  const candidates = services.filter((s) => re.test(s.name) && s.type === "MapServer");
  console.log(`\n  ${candidates.length} candidate(s) matching /SMA|Surface_Management|Public_Land|admin/i:`);
  for (const c of candidates) console.log(`    * ${c.name}`);

  let best: {
    name: string;
    layerId: number;
    layerName: string;
    fields: string[];
    geom: string;
  } | null = null;

  for (const c of candidates) {
    const msUrl = `https://gis.blm.gov/arcgis/rest/services/${c.name}/MapServer?f=json`;
    console.log(`\n  GET ${msUrl}`);
    const cr = await getJson(msUrl);
    if (!cr.ok) {
      console.log(`    FAIL ${cr.status} ${cr.error ?? ""}`);
      continue;
    }
    const layers = (cr.json.layers ?? []) as { id: number; name: string; geometryType?: string }[];
    console.log(`    ${layers.length} layer(s):`);
    for (const L of layers) {
      console.log(`      - layer ${L.id}: ${L.name} (${L.geometryType ?? "?"})`);
    }
    if (layers.length === 0) continue;

    // Inspect layer 0 (where SMA boundaries usually live).
    const layer0 = layers[0];
    const layerUrl = `https://gis.blm.gov/arcgis/rest/services/${c.name}/MapServer/${layer0.id}?f=json`;
    const lr = await getJson(layerUrl);
    if (!lr.ok) {
      console.log(`    layer ${layer0.id} fetch FAIL ${lr.status}`);
      continue;
    }
    const fields = ((lr.json.fields ?? []) as { name: string; type?: string }[]).map((f) => f.name);
    const geom = (lr.json.geometryType ?? "?") as string;
    console.log(`    layer 0 (${layer0.name}) geometry=${geom} fields(${fields.length}):`);
    console.log(`      ${fields.join(", ")}`);

    const isPolygon = /polygon/i.test(geom);
    const adminFields = ["ADMIN_UNIT", "ADMIN_ST", "AGENCY", "ADMIN_AGNCY", "SMA_TYPE", "SMA_NAME", "ADMIN_AGENCY_CODE"];
    const matched = adminFields.filter((f) => fields.includes(f));
    if (isPolygon && matched.length > 0) {
      console.log(`    >>> matches: polygon + admin fields [${matched.join(", ")}]`);
      // Prefer a name that explicitly mentions SMA over generic admin.
      if (best === null || /SMA/i.test(c.name)) {
        best = { name: c.name, layerId: layer0.id, layerName: layer0.name, fields, geom };
      }
    }
  }

  const oldUrl = "https://gis.blm.gov/arcgis/rest/services/lands/BLM_Natl_SMA_LimitedFee/MapServer/0/query";
  if (best) {
    const newUrl = `https://gis.blm.gov/arcgis/rest/services/${best.name}/MapServer/${best.layerId}/query`;
    const stateField = best.fields.includes("ADMIN_ST")
      ? "ADMIN_ST"
      : best.fields.includes("STATE_NAME")
        ? "STATE_NAME"
        : best.fields.includes("STATE")
          ? "STATE"
          : "(no state field detected)";
    console.log(`\n  >>> SELECTED: ${newUrl}`);
    console.log(`      state-filter field: ${stateField}`);
    findings.push({
      source: "blm_sma",
      oldUrl,
      newUrl,
      confidence: /SMA/i.test(best.name) ? "high" : "medium",
      notes: `layer ${best.layerId} "${best.layerName}" (${best.geom}); state field=${stateField}`,
    });
  } else {
    findings.push({
      source: "blm_sma",
      oldUrl,
      newUrl: "(none — manual review of candidate list above)",
      confidence: "low",
      notes: "No service in /lands matched polygon + admin/SMA criteria",
    });
  }
}

// =====================================================================
// PROBE 2 — USFS Road Core
// =====================================================================
async function probeUsfsRoads(edwServices: { name: string; type: string }[]): Promise<void> {
  header("PROBE 2: USFS Road Core — find road service in EDW catalog");
  const re = /RoadCore|Road|MVUM/i;
  // Exclude trail-only services so the road match isn't polluted.
  const candidates = edwServices.filter(
    (s) => re.test(s.name) && s.type === "MapServer" && !/Trail/i.test(s.name),
  );
  console.log(`  ${candidates.length} candidate(s) matching /RoadCore|Road|MVUM/i (excluding Trail):`);
  for (const c of candidates) console.log(`    * ${c.name}`);

  let best: {
    name: string;
    layerId: number;
    layerName: string;
    fields: string[];
    geom: string;
  } | null = null;

  for (const c of candidates) {
    const msUrl = `https://apps.fs.usda.gov/arcx/rest/services/${c.name}/MapServer?f=json`;
    console.log(`\n  GET ${msUrl}`);
    const cr = await getJson(msUrl);
    if (!cr.ok) {
      console.log(`    FAIL ${cr.status} ${cr.error ?? ""}`);
      continue;
    }
    const layers = (cr.json.layers ?? []) as { id: number; name: string; geometryType?: string }[];
    console.log(`    ${layers.length} layer(s):`);
    for (const L of layers) {
      console.log(`      - layer ${L.id}: ${L.name} (${L.geometryType ?? "?"})`);
    }
    if (layers.length === 0) continue;

    const layer0 = layers[0];
    const layerUrl = `https://apps.fs.usda.gov/arcx/rest/services/${c.name}/MapServer/${layer0.id}?f=json`;
    const lr = await getJson(layerUrl);
    if (!lr.ok) {
      console.log(`    layer ${layer0.id} fetch FAIL ${lr.status}`);
      continue;
    }
    const fields = ((lr.json.fields ?? []) as { name: string; type?: string }[]).map((f) => f.name);
    const geom = (lr.json.geometryType ?? "?") as string;
    console.log(`    layer 0 (${layer0.name}) geometry=${geom} fields(${fields.length}):`);
    console.log(`      ${fields.join(", ")}`);

    const isLine = /line|polyline/i.test(geom);
    const roadFields = ["ROUTE_ID", "RTE_CN", "VEHICLE_CLASS", "OPER_MAINT_LEVEL", "ROAD_NAME", "ID"];
    const matched = roadFields.filter((f) => fields.includes(f));
    if (isLine && matched.length >= 1) {
      console.log(`    >>> matches: line + road fields [${matched.join(", ")}]`);
      if (best === null || /RoadCore/i.test(c.name)) {
        best = { name: c.name, layerId: layer0.id, layerName: layer0.name, fields, geom };
      }
    }
  }

  const oldUrl = "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_RoadCore_01/MapServer/0/query";
  if (best) {
    const newUrl = `https://apps.fs.usda.gov/arcx/rest/services/${best.name}/MapServer/${best.layerId}/query`;
    const regionField = best.fields.includes("REGION_CODE")
      ? "REGION_CODE"
      : best.fields.includes("REGION")
        ? "REGION"
        : best.fields.includes("REGIONCODE")
          ? "REGIONCODE"
          : "(no region field detected)";
    console.log(`\n  >>> SELECTED: ${newUrl}`);
    console.log(`      region-filter field: ${regionField}`);
    findings.push({
      source: "usfs_roads",
      oldUrl,
      newUrl,
      confidence: /RoadCore/i.test(best.name) ? "high" : "medium",
      notes: `layer ${best.layerId} "${best.layerName}" (${best.geom}); region field=${regionField}`,
    });
  } else {
    findings.push({
      source: "usfs_roads",
      oldUrl,
      newUrl: "(none — manual review of candidate list above)",
      confidence: "low",
      notes: "No service in /EDW matched line + road-id criteria",
    });
  }
}

// =====================================================================
// PROBE 3 — USFS Trail layer field discovery
// =====================================================================
async function probeUsfsTrails(): Promise<void> {
  header("PROBE 3: USFS Trail — confirm layer 0 fields on EDW_TrailNFSPublish_01");
  const url =
    "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0?f=json";
  console.log(`GET ${url}`);
  const r = await getJson(url);
  const oldUrl =
    "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0/query";

  if (!r.ok) {
    console.log(`  FAIL ${r.status} ${r.error ?? ""}`);
    findings.push({
      source: "usfs_trails",
      oldUrl,
      newUrl: "(layer fetch failed — see Probe 2 candidates)",
      confidence: "low",
      notes: `_01 layer 0 fetch: ${r.error ?? "HTTP " + r.status}`,
    });
    return;
  }

  const layerName = r.json.name;
  const geom = r.json.geometryType;
  const fields = (r.json.fields ?? []) as { name: string; type?: string; alias?: string }[];
  console.log(`  layer name: ${layerName}`);
  console.log(`  geometry: ${geom}`);
  console.log(`  ${fields.length} field(s):`);
  console.log(`  ${describeLayerFields(fields)}`);

  const fieldNames = fields.map((f) => f.name);
  // Region-style fields (single-digit USFS region) and state-style fields.
  const regionField =
    fieldNames.find((n) => /^REGION$/i.test(n)) ??
    fieldNames.find((n) => /REGIONCODE/i.test(n)) ??
    fieldNames.find((n) => /REGION_CODE/i.test(n)) ??
    fieldNames.find((n) => /^REGNO?$/i.test(n)) ??
    fieldNames.find((n) => /REGION/i.test(n));
  const stateField =
    fieldNames.find((n) => /^STATE$/i.test(n)) ??
    fieldNames.find((n) => /STATE_CD/i.test(n)) ??
    fieldNames.find((n) => /STATE_ABBR/i.test(n)) ??
    fieldNames.find((n) => /^ADMIN_ST$/i.test(n));
  console.log(`  region-filter candidate: ${regionField ?? "(none found)"}`);
  console.log(`  state-filter  candidate: ${stateField ?? "(none found)"}`);

  // The service exists (returned 200 + valid JSON) — keep the same URL,
  // just fix the WHERE clause field name.
  const filterField = regionField ?? stateField;
  findings.push({
    source: "usfs_trails",
    oldUrl,
    newUrl: oldUrl, // same endpoint
    confidence: filterField ? "high" : "medium",
    notes:
      `service alive; old WHERE used REGION_CODE which doesn't exist. ` +
      `correct field: ${filterField ?? "(none — broaden filter)"}`,
  });
}

// =====================================================================
// PROBE 4 — USFS Wilderness layer field discovery
// =====================================================================
async function probeUsfsWilderness(edwServices: { name: string; type: string }[]): Promise<void> {
  header("PROBE 4: USFS Wilderness — fields on _01, fallback to catalog if 404");
  const url =
    "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_Wilderness_01/MapServer/0?f=json";
  console.log(`GET ${url}`);
  const r = await getJson(url);
  const oldUrl =
    "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_Wilderness_01/MapServer/0/query";

  if (r.ok && !r.json.error) {
    const layerName = r.json.name;
    const geom = r.json.geometryType;
    const fields = (r.json.fields ?? []) as { name: string; type?: string }[];
    console.log(`  layer name: ${layerName}`);
    console.log(`  geometry: ${geom}`);
    console.log(`  ${fields.length} field(s):`);
    console.log(`  ${describeLayerFields(fields)}`);

    const fieldNames = fields.map((f) => f.name);
    const stateField =
      fieldNames.find((n) => /^STATE$/i.test(n)) ??
      fieldNames.find((n) => /STATE_CD/i.test(n)) ??
      fieldNames.find((n) => /STATE_ABBR/i.test(n)) ??
      fieldNames.find((n) => /STATE_NM/i.test(n)) ??
      fieldNames.find((n) => /^ADMIN_ST$/i.test(n));
    console.log(`  state-filter candidate: ${stateField ?? "(none found)"}`);

    findings.push({
      source: "usfs_wilderness",
      oldUrl,
      newUrl: oldUrl,
      confidence: stateField ? "high" : "medium",
      notes:
        `service alive; old WHERE used STATE which may not match. ` +
        `correct field: ${stateField ?? "(none — broaden filter)"}`,
    });
    return;
  }

  console.log(`  layer fetch FAIL ${r.status} ${r.error ?? ""} — falling back to /EDW catalog`);
  const wRe = /Wilderness/i;
  const candidates = edwServices.filter((s) => wRe.test(s.name) && s.type === "MapServer");
  console.log(`  ${candidates.length} EDW candidate(s) matching /Wilderness/i:`);
  for (const c of candidates) console.log(`    * ${c.name}`);

  if (candidates.length > 0) {
    findings.push({
      source: "usfs_wilderness",
      oldUrl,
      newUrl: `https://apps.fs.usda.gov/arcx/rest/services/${candidates[0].name}/MapServer/0/query`,
      confidence: "medium",
      notes: `_01 dead; first wilderness candidate from catalog: ${candidates[0].name}`,
    });
  } else {
    findings.push({
      source: "usfs_wilderness",
      oldUrl,
      newUrl: "(none — no Wilderness service found in EDW catalog)",
      confidence: "low",
      notes: "EDW catalog has no /Wilderness/i match",
    });
  }
}

// =====================================================================
// PROBE 5 — PAD-US ScienceBase item
// =====================================================================
async function probePadUs(): Promise<void> {
  header("PROBE 5: PAD-US — current ScienceBase item files / webLinks / children");
  const itemId = "652ef930d34edd15305a9b03";
  const itemUrl = `https://www.sciencebase.gov/catalog/item/${itemId}?format=json`;
  console.log(`GET ${itemUrl}`);
  const r = await getJson(itemUrl);
  const oldUrl =
    "https://www.sciencebase.gov/catalog/file/get/652ef930d34edd15305a9b03?f=__disk__88%2F38%2F90%2F8838902dac99a0a18b4bf7ec5c66c47ac5d9ea1f";

  if (!r.ok) {
    console.log(`  FAIL ${r.status} ${r.error ?? ""}`);
    findings.push({
      source: "padus_co_ut",
      oldUrl,
      newUrl: "(item fetch failed)",
      confidence: "low",
      notes: `ScienceBase item ${itemId}: ${r.error ?? "HTTP " + r.status}`,
    });
    return;
  }

  const item = r.json;
  console.log(`  Title: ${item.title}`);
  if (item.summary) {
    const s = String(item.summary).replace(/\s+/g, " ").slice(0, 200);
    console.log(`  Summary: ${s}${s.length >= 200 ? "..." : ""}`);
  }

  const files = (item.files ?? []) as Array<{
    name?: string;
    contentType?: string;
    size?: number;
    url?: string;
    downloadUri?: string;
  }>;
  console.log(`\n  files (${files.length}):`);
  for (const f of files) {
    const sizeMB = f.size ? `${(f.size / 1024 / 1024).toFixed(1)} MB` : "?";
    console.log(`    - ${f.name ?? "(unnamed)"}  [${f.contentType ?? "?"}, ${sizeMB}]`);
    if (f.url) console.log(`        url: ${f.url}`);
    if (f.downloadUri) console.log(`        downloadUri: ${f.downloadUri}`);
  }

  const webLinks = (item.webLinks ?? []) as Array<{
    type?: string;
    title?: string;
    uri?: string;
  }>;
  console.log(`\n  webLinks (${webLinks.length}):`);
  for (const w of webLinks) {
    console.log(`    - [${w.type ?? "?"}] ${w.title ?? "(untitled)"}`);
    console.log(`        uri: ${w.uri ?? ""}`);
  }

  const hasChildren = item.hasChildren === true;
  console.log(`\n  hasChildren: ${hasChildren}`);

  let childMatch: { id: string; title: string } | null = null;
  if (hasChildren) {
    const childrenUrl = `https://www.sciencebase.gov/catalog/items?filter=parentIdExcludingLinks=${itemId}&format=json&max=50`;
    console.log(`  GET ${childrenUrl}`);
    const cr = await getJson(childrenUrl);
    if (cr.ok) {
      const items = (cr.json.items ?? []) as Array<{ id: string; title: string }>;
      console.log(`  ${items.length} child item(s):`);
      for (const c of items) {
        console.log(`    - ${c.id}  ${c.title}`);
      }
      childMatch =
        items.find((i) => /State.*CO|Colorado/i.test(i.title)) ??
        items.find((i) => /State.*UT|Utah/i.test(i.title)) ??
        items.find((i) => /Combined.*GeoPackage/i.test(i.title)) ??
        items[0] ??
        null;
    } else {
      console.log(`    children fetch FAIL ${cr.status}`);
    }
  }

  // Decide best new URL: prefer a Combined GeoPackage file, else first GeoPackage file, else child item ID.
  let newUrl = "";
  let confidence: "high" | "medium" | "low" = "low";
  let notes = "";

  const gpkgCombined = files.find((f) => /combined.*geopackage|combined.*gpkg/i.test(f.name ?? ""));
  const anyGpkg = files.find((f) => /geopackage|gpkg/i.test(f.name ?? ""));
  const anyZip = files.find((f) => /\.zip$/i.test(f.name ?? ""));

  if (gpkgCombined?.url || gpkgCombined?.downloadUri) {
    newUrl = gpkgCombined.url ?? gpkgCombined.downloadUri!;
    confidence = "high";
    notes = `Combined GeoPackage on item: ${gpkgCombined.name}`;
  } else if (anyGpkg?.url || anyGpkg?.downloadUri) {
    newUrl = anyGpkg.url ?? anyGpkg.downloadUri!;
    confidence = "medium";
    notes = `GeoPackage file on item: ${anyGpkg.name}`;
  } else if (anyZip?.url || anyZip?.downloadUri) {
    newUrl = anyZip.url ?? anyZip.downloadUri!;
    confidence = "medium";
    notes = `Zip file on item: ${anyZip.name}`;
  } else if (childMatch) {
    newUrl = `https://www.sciencebase.gov/catalog/item/${childMatch.id}?format=json (follow this child for files)`;
    confidence = "low";
    notes = `Item has no direct files; child "${childMatch.title}" likely holds distribution`;
  } else {
    newUrl = "(no files / no children — manual review)";
    confidence = "low";
    notes = "Item has neither files nor children";
  }

  findings.push({ source: "padus_co_ut", oldUrl, newUrl, confidence, notes });
}

// =====================================================================
// EDW catalog (shared between probe 2 and probe 4 fallback)
// =====================================================================
async function fetchEdwCatalog(): Promise<{ name: string; type: string }[]> {
  header("PRELUDE: USFS EDW catalog listing (shared by Probe 2 and Probe 4)");
  const catalogUrl = "https://apps.fs.usda.gov/arcx/rest/services/EDW?f=json";
  console.log(`GET ${catalogUrl}`);
  const r = await getJson(catalogUrl);
  if (!r.ok) {
    console.log(`  FAIL ${r.status} ${r.error ?? ""}`);
    return [];
  }
  const services = (r.json.services ?? []) as { name: string; type: string }[];
  console.log(`  ${services.length} services in /EDW`);
  // Don't dump all of them — print only matches relevant to our probes.
  const interesting = services.filter((s) =>
    /Road|Trail|Wilderness|MVUM/i.test(s.name),
  );
  console.log(`  ${interesting.length} services matching /Road|Trail|Wilderness|MVUM/i:`);
  for (const s of interesting) console.log(`    - [${s.type}] ${s.name}`);
  return services;
}

// =====================================================================
function printSummaryTable(): void {
  header("SUMMARY");
  const rows: Array<[string, string, string, string]> = [
    ["Source", "Old URL", "New URL / Field", "Conf"],
  ];
  for (const f of findings) {
    rows.push([
      f.source,
      truncate(f.oldUrl, 50),
      truncate(f.newUrl, 70) + (f.notes ? `\n      notes: ${f.notes}` : ""),
      f.confidence,
    ]);
  }
  for (const r of rows) {
    console.log(`\n${r[0].padEnd(18)} | ${r[3]}`);
    console.log(`  old: ${r[1]}`);
    console.log(`  new: ${r[2]}`);
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

async function main(): Promise<void> {
  console.log("Step 5a discovery: probing for live endpoints (no downloads)\n");

  const edwServices = await fetchEdwCatalog();

  await probeBlmSma();
  await probeUsfsRoads(edwServices);
  await probeUsfsTrails();
  await probeUsfsWilderness(edwServices);
  await probePadUs();

  printSummaryTable();
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("FAILED:", msg);
  process.exit(1);
});
