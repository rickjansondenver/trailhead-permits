// Shared spatial-intersect query used by both the /api/intersect route handler
// and scripts/etl/verify.ts. Takes a GeoJSON LineString in EPSG:4326, returns
// the ordered surface_management_agency segments it crosses with per-segment
// overlap length in miles.
//
// Query shape matches the original verify.ts imogeneIntersect query — the only
// difference is the input LineString arrives via ST_GeomFromGeoJSON instead of
// being read directly from poi_library.centerline.

import type postgres from "postgres";

/**
 * GeoJSON LineString geometry (RFC 7946). Coordinates are [lng, lat] tuples;
 * a third element (z) is tolerated by PostGIS but our pipeline strips it
 * upstream in the GPX parser.
 */
export interface GeoJsonLineString {
  type: "LineString";
  coordinates: number[][];
}

export interface IntersectSegment {
  mang_name: string | null;
  unit_nm: string | null;
  overlap_miles: number;
}

/**
 * Intersect a route LineString with surface_management_agency. Returns one
 * row per SMA polygon the route crosses, ordered by descending overlap
 * length. Empty array if the route intersects nothing.
 *
 * The route geometry is passed as GeoJSON. ST_GeomFromGeoJSON does not infer
 * an SRID from the GeoJSON CRS member (which RFC 7946 deprecates anyway), so
 * we explicitly ST_SetSRID to 4326 — matching how the loader and seed store
 * everything.
 */
export async function intersectSurfaceManagement(
  sql: postgres.Sql,
  lineString: GeoJsonLineString,
): Promise<IntersectSegment[]> {
  const geojsonText = JSON.stringify(lineString);
  const rows = await sql<IntersectSegment[]>`
    WITH route AS (
      SELECT ST_SetSRID(ST_GeomFromGeoJSON(${geojsonText}), 4326) AS geom
    )
    SELECT
      sma.mang_name,
      sma.unit_nm,
      ST_Length(ST_Intersection(route.geom, sma.geom)::geography) / 1609.344 AS overlap_miles
    FROM route
    JOIN surface_management_agency sma
      ON ST_Intersects(route.geom, sma.geom)
    ORDER BY overlap_miles DESC
  `;
  return rows;
}
