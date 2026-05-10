// Registry of upstream spatial datasets we ingest.
// Three kinds:
//   - "static_zip" / "static_geojson": a single HTTP file at a stable URL.
//     For static_zip, the post-extraction contents drive verification:
//     a shapefile zip yields .shp + sidecars (verified explicitly), a
//     File-Geodatabase zip yields a *.gdb directory.
//   - "arcgis_query": an ArcGIS REST FeatureService/MapServer query endpoint
//     that we page through and serialize to one GeoJSON file. May be set
//     into "resilient" mode for endpoints that throttle/500 on heavy pages.
//
// All paths in `savedAs` / `expectedFiles` are RELATIVE to data/raw/.

export type SourceId =
  | "padus_national_clip"
  | "usfs_roads_co_ut_bbox"
  | "usfs_trails"
  | "usfs_wilderness"
  | "tribal_lar";

export interface StaticSource {
  kind: "static_zip" | "static_geojson";
  id: SourceId;
  label: string;
  url: string;
  savedAs: string;
  expectedFiles: string[];
  sizeRangeMB: { min: number; max: number };
  notes: string;
  version?: string;
}

export interface ArcGisSource {
  kind: "arcgis_query";
  id: SourceId;
  label: string;
  endpoint: string;                                // .../MapServer/<layerId>/query
  where: string;                                   // pass "1=1" for unfiltered
  bbox?: [number, number, number, number];          // [west, south, east, north] WGS84
  outFields: string;
  outSR: number;
  pageSize: number;
  savedAs: string;
  expectedFiles: string[];
  sizeRangeMB: { min: number; max: number };
  featureRange: { min: number; max: number };
  notes: string;

  // ----- Resilient pagination (optional) -----
  // When set, the fetcher retries each page on 5xx with exponential backoff,
  // logs offsets that still fail after retries, and (if enabled) does a
  // second pass over those offsets after the main loop.
  retryOn5xx?: boolean;                            // default false
  retryCount?: number;                             // default 0
  retryBackoffMs?: number[];                       // [1000, 4000, 16000]
  continueOnPageFailure?: boolean;                 // default false
  logFailedOffsetsPath?: string;                   // path under data/processed/
  secondPassFailedOffsets?: boolean;               // default false
}

export type Source = StaticSource | ArcGisSource;

export const RAW_DIR = "data/raw";

// CO+UT roughed-out bounding box in WGS84.
const CO_UT_BBOX: [number, number, number, number] = [-113.0, 36.5, -101.5, 41.5];

export const SOURCES: Source[] = [
  {
    kind: "static_zip",
    id: "padus_national_clip",
    label: "PAD-US 4.0 National File Geodatabase (clip CO+UT in 5b)",
    // The original `manager/download/<cuid>` URL returns the ScienceBase File Manager
    // SPA (HTML), not the file. The legacy `?name=` query against the public
    // catalog/file/get endpoint resolves the same S3-backed file unauthenticated.
    url: "https://www.sciencebase.gov/catalog/file/get/652ef930d34edd15305a9b03?name=PADUS4_0Geodatabase.zip",
    savedAs: "padus/PADUS4_0Geodatabase.zip",
    expectedFiles: ["padus/PADUS4_0Geodatabase.zip"],
    sizeRangeMB: { min: 1500, max: 2000 },
    notes:
      "PAD-US 4.0 national, ~1.59 GB. Source for BOTH the padus table AND the surface_management_agency table — the latter is derived in 5b by filtering PAD-US polygons by Mang_Name (BLM/USFS/NPS/USFWS/BIA/STATE/etc.). Clipped to CO+UT bbox in 5b.",
    version: "4.0",
  },
  {
    kind: "arcgis_query",
    id: "usfs_roads_co_ut_bbox",
    label: "USFS RoadBasic (CO+UT bbox)",
    endpoint:
      "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_RoadBasic_01/MapServer/0/query",
    where: "1=1",
    bbox: CO_UT_BBOX,
    outFields: "*",
    outSR: 4326,
    pageSize: 2000,
    savedAs: "usfs/road_core/usfs_roads_co_ut.geojson",
    expectedFiles: ["usfs/road_core/usfs_roads_co_ut.geojson"],
    sizeRangeMB: { min: 5, max: 4000 },
    featureRange: { min: 1000, max: 5000000 },
    notes:
      "Switched from EDW_RoadCore_01 (deprecated) to EDW_RoadBasic_01. Bbox filter (admin_org prefix filtering is brittle).",
  },
  {
    kind: "arcgis_query",
    id: "usfs_trails",
    label: "USFS National Forest System Trails (CO+UT bbox, resilient)",
    endpoint:
      "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0/query",
    where: "1=1",
    bbox: CO_UT_BBOX,
    outFields: "*",
    outSR: 4326,
    pageSize: 500,
    savedAs: "usfs/trail_mvum/usfs_trails_co_ut.geojson",
    expectedFiles: ["usfs/trail_mvum/usfs_trails_co_ut.geojson"],
    sizeRangeMB: { min: 1, max: 1500 },
    featureRange: { min: 500, max: 1000000 },
    notes:
      "Resilient pagination. Server-side throttling on bigger pages — 500/page with exponential backoff. Logs failed offsets for second pass.",
    retryOn5xx: true,
    retryCount: 3,
    retryBackoffMs: [1000, 4000, 16000],
    continueOnPageFailure: true,
    logFailedOffsetsPath: "data/processed/usfs_trails_failed_offsets.txt",
    secondPassFailedOffsets: true,
  },
  {
    kind: "static_zip",
    id: "usfs_wilderness",
    label: "USFS National Wilderness Areas (static shapefile, national)",
    url: "https://data.fs.usda.gov/geodata/edw/edw_resources/shp/S_USA.Wilderness.zip",
    savedAs: "usfs/wilderness/S_USA.Wilderness.zip",
    expectedFiles: ["usfs/wilderness/S_USA.Wilderness.zip"],
    sizeRangeMB: { min: 20, max: 30 },
    notes: "USFS EDW static shapefile, national. Clip CO+UT in 5b.",
  },
  {
    kind: "arcgis_query",
    id: "tribal_lar",
    label: "BIA AIAN National LAR (national — tribal lockout)",
    endpoint:
      "https://biamaps.geoplatform.gov/server/rest/services/DivLTR/BIA_AIAN_National_LAR/MapServer/0/query",
    where: "1=1",
    outFields: "*",
    outSR: 4326,
    pageSize: 2000,
    savedAs: "bia/bia_aian_lar_national.geojson",
    expectedFiles: ["bia/bia_aian_lar_national.geojson"],
    sizeRangeMB: { min: 0.5, max: 2500 },
    featureRange: { min: 100, max: 5000000 },
    notes:
      "BIA American Indian/Alaska Native Land Area Representations — full national set; tribal lands span CO/UT borders unpredictably.",
  },
];

// blm_sma was previously a separate ArcGIS source; the cached MapServer query
// endpoint failed under load (HTTP 500 on bbox queries returning 449k features),
// the BLM EGIS hub static download API does not generate files for cached
// MapServer items, and PAD-US 4.0 already includes BLM Surface Management
// polygons via the Mang_Name field. The surface_management_agency table is
// derived from PAD-US in 5b instead.
