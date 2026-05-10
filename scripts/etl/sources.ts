// Registry of upstream spatial datasets we ingest.
// Two kinds:
//   - "static_zip" / "static_geojson": a single HTTP file at a stable URL
//   - "arcgis_query": an ArcGIS REST FeatureService/MapServer query endpoint
//                     that we page through and serialize to one GeoJSON file
//
// All paths in `savedAs` / `expectedFiles` are RELATIVE to data/raw/.

export type SourceId =
  | "padus_national_clip"
  | "blm_sma"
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
  endpoint: string;                              // .../MapServer/<layerId>/query
  where: string;                                 // pass "1=1" for unfiltered
  bbox?: [number, number, number, number];        // [west, south, east, north] WGS84
  outFields: string;
  outSR: number;
  pageSize: number;
  savedAs: string;
  expectedFiles: string[];
  sizeRangeMB: { min: number; max: number };
  featureRange: { min: number; max: number };
  notes: string;
}

export type Source = StaticSource | ArcGisSource;

export const RAW_DIR = "data/raw";

// CO+UT roughed-out bounding box in WGS84. West edge clears the UT/NV line,
// east clears CO/KS, south clears UT/AZ + CO/NM, north clears UT/ID + CO/WY.
const CO_UT_BBOX: [number, number, number, number] = [-113.0, 36.5, -101.5, 41.5];

export const SOURCES: Source[] = [
  {
    kind: "static_zip",
    id: "padus_national_clip",
    label: "PAD-US 4.0 National File Geodatabase (clip CO+UT in 5b)",
    // The original `manager/download/<cuid>` URL returns the ScienceBase File Manager
    // SPA (HTML), not the file — that path is for browser users who load the React
    // app and trigger an authenticated S3 download. The legacy `?name=` query against
    // the public catalog/file/get endpoint resolves the same S3-backed file
    // unauthenticated and serves application/x-zip-compressed bytes directly.
    url: "https://www.sciencebase.gov/catalog/file/get/652ef930d34edd15305a9b03?name=PADUS4_0Geodatabase.zip",
    savedAs: "padus/PADUS4_0Geodatabase.zip",
    expectedFiles: ["padus/PADUS4_0Geodatabase.zip"],
    sizeRangeMB: { min: 1500, max: 2000 },
    notes:
      "PAD-US 4.0 national, ~1.59 GB. Source file is S3-backed (pathOnDisk=__s3__). Clipped to CO+UT bbox in 5b.",
    version: "4.0",
  },
  {
    kind: "arcgis_query",
    id: "blm_sma",
    label: "BLM SMA Cached_without_PriUnk layer 1 (CO+UT bbox)",
    endpoint:
      "https://gis.blm.gov/arcgis/rest/services/lands/BLM_Natl_SMA_Cached_without_PriUnk/MapServer/1/query",
    where: "1=1",
    bbox: CO_UT_BBOX,
    outFields: "*",
    outSR: 4326,
    pageSize: 2000,
    savedAs: "blm_sma/blm_sma_co_ut_bbox.geojson",
    expectedFiles: ["blm_sma/blm_sma_co_ut_bbox.geojson"],
    sizeRangeMB: { min: 0.5, max: 1500 },
    featureRange: { min: 100, max: 500000 },
    notes:
      "BLM Cached SMA service, layer 1 (Surface Management Agency, all agencies). Bbox-filtered. Cached MapServer (Query capability confirmed).",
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
    label: "USFS National Forest System Trails (CO+UT bbox)",
    endpoint:
      "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0/query",
    where: "1=1",
    bbox: CO_UT_BBOX,
    outFields: "*",
    outSR: 4326,
    pageSize: 2000,
    savedAs: "usfs/trail_mvum/usfs_trails_co_ut.geojson",
    expectedFiles: ["usfs/trail_mvum/usfs_trails_co_ut.geojson"],
    sizeRangeMB: { min: 1, max: 1500 },
    featureRange: { min: 500, max: 1000000 },
    notes:
      "EDW_TrailNFSPublish_01 layer 0 (105 fields). Bbox filter — service has no region/state field.",
  },
  {
    kind: "arcgis_query",
    id: "usfs_wilderness",
    label: "USFS National Wilderness Areas (national, no filter)",
    endpoint:
      "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_Wilderness_01/MapServer/0/query",
    where: "1=1",
    outFields: "*",
    outSR: 4326,
    pageSize: 2000,
    savedAs: "usfs/wilderness/usfs_wilderness_national.geojson",
    expectedFiles: ["usfs/wilderness/usfs_wilderness_national.geojson"],
    sizeRangeMB: { min: 0.05, max: 200 },
    featureRange: { min: 100, max: 10000 },
    notes: "Small layer (~800 features). Download national, clip CO+UT in 5b via ST_Intersects.",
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
