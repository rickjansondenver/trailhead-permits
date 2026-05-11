// Lazy-memoized loaders for the rules registry and shims. Reads
// data/rules/{v2026Q2.json, _county-mapping.json, _sub-unit-administration.json},
// validates via Zod, returns typed shapes. Throws on validation failure with
// the Zod error message — fail loud, no fallbacks.
//
// Lazy + memoized so that importing this module doesn't crash module init
// when the JSON files are missing (which happens transiently during Step 2
// of Round 2 before Step 3 lands). Tests that don't touch the matrix engine
// don't pay the load cost.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  CountyMappingSchema,
  RegistrySchema,
  SubUnitAdminSchema,
  type CountyMapping,
  type Registry,
  type SubUnitAdmin,
} from "./schema";

const REGISTRY_PATH = join(process.cwd(), "data", "rules", "v2026Q2.json");
const COUNTY_MAPPING_PATH = join(
  process.cwd(),
  "data",
  "rules",
  "_county-mapping.json",
);
const SUB_UNIT_ADMIN_PATH = join(
  process.cwd(),
  "data",
  "rules",
  "_sub-unit-administration.json",
);

function loadJson<T>(path: string, schema: z.ZodType<T>): T {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Failed to read ${path}: ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Failed to parse JSON in ${path}: ${msg}`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Schema validation failed for ${path}: ${JSON.stringify(result.error.issues, null, 2)}`,
    );
  }
  return result.data;
}

let registryCache: Registry | null = null;
let countyMappingCache: CountyMapping | null = null;
let subUnitAdminCache: SubUnitAdmin | null = null;

export function getRegistry(): Registry {
  if (!registryCache) registryCache = loadJson(REGISTRY_PATH, RegistrySchema);
  return registryCache;
}

export function getCountyMapping(): CountyMapping {
  if (!countyMappingCache)
    countyMappingCache = loadJson(COUNTY_MAPPING_PATH, CountyMappingSchema);
  return countyMappingCache;
}

export function getSubUnitAdmin(): SubUnitAdmin {
  if (!subUnitAdminCache)
    subUnitAdminCache = loadJson(SUB_UNIT_ADMIN_PATH, SubUnitAdminSchema);
  return subUnitAdminCache;
}

/** Test-only escape hatch: drop memoized state so a subsequent get reloads from disk. */
export function _resetRegistryCacheForTests(): void {
  registryCache = null;
  countyMappingCache = null;
  subUnitAdminCache = null;
}
