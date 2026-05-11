// Parse a GPX document into a single 2D LineString in EPSG:4326.
//
// Handles the three shapes Round-1 cares about:
//   (a) one <trk> with one <trkseg>
//   (b) one <trk> with multiple <trkseg>, merged in document order
//   (c) one <rte> of <rtept> waypoints
// Multiple <trk> elements are merged in document order. Elevation (z) and
// time are stripped — the spatial layer is 2D only.
//
// Throws `GpxParseError` with a specific message for the malformed/empty
// cases so the route handler can return a 400 with a clear reason instead
// of 500ing or silently coercing.

import { gpx } from "@tmcw/togeojson";
import { DOMParser } from "@xmldom/xmldom";
import type { GeoJsonLineString } from "../gis/intersect";

export class GpxParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GpxParseError";
  }
}

/** togeojson's output shape for the geometries we care about. */
interface GeoJsonFeature {
  type: "Feature";
  geometry:
    | { type: "LineString"; coordinates: number[][] }
    | { type: "MultiLineString"; coordinates: number[][][] }
    | { type: string; coordinates: unknown }
    | null;
  properties: unknown;
}

interface GeoJsonFeatureCollection {
  type: "FeatureCollection";
  features: GeoJsonFeature[];
}

/**
 * Parse GPX XML to a single 2D LineString. Merges multiple track segments
 * and multiple tracks in document order; falls back to <rte> if no <trk>
 * present.
 *
 * @throws GpxParseError if XML is malformed, no track/route present, or the
 *         resulting geometry has fewer than 2 coordinates.
 */
export function parseGpxToLineString(xml: string): GeoJsonLineString {
  if (!xml || xml.trim().length === 0) {
    throw new GpxParseError("GPX input is empty");
  }

  // @xmldom/xmldom surfaces non-fatal warnings via onError but throws
  // ParseError directly for fatal issues (unclosed tags, etc.) — both paths
  // need to be funneled into a GpxParseError so the route handler can 400.
  const warnings: string[] = [];
  const parser = new DOMParser({
    onError: (_level, msg) => {
      warnings.push(typeof msg === "string" ? msg : String(msg));
    },
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let doc: any;
  try {
    doc = parser.parseFromString(xml, "text/xml");
  } catch (e) {
    throw new GpxParseError(
      `GPX XML is malformed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (warnings.length > 0) {
    throw new GpxParseError(`GPX XML is malformed: ${warnings[0]}`);
  }
  if (!doc || !doc.documentElement) {
    throw new GpxParseError("GPX XML is malformed: no root element");
  }

  const fc = gpx(doc) as unknown as GeoJsonFeatureCollection;
  if (!fc || !Array.isArray(fc.features) || fc.features.length === 0) {
    throw new GpxParseError(
      "GPX contains no track (<trk>) or route (<rte>) elements",
    );
  }

  // togeojson emits one Feature per <trk> (geometry = MultiLineString covering
  // all segments) and one Feature per <rte> (geometry = LineString). Concatenate
  // every linear part in document order to a single coordinate list.
  const merged: number[][] = [];
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === "LineString" && Array.isArray(g.coordinates)) {
      for (const c of g.coordinates as number[][]) merged.push(strip2d(c));
    } else if (g.type === "MultiLineString" && Array.isArray(g.coordinates)) {
      for (const seg of g.coordinates as number[][][]) {
        for (const c of seg) merged.push(strip2d(c));
      }
    }
    // Other geometry types (Point waypoints, etc.) are ignored.
  }

  if (merged.length < 2) {
    throw new GpxParseError(
      `GPX track/route geometry has fewer than 2 coordinates (got ${merged.length})`,
    );
  }

  return { type: "LineString", coordinates: merged };
}

/** Drop z/m, keep [lng, lat]. */
function strip2d(coord: number[]): [number, number] {
  return [coord[0], coord[1]];
}
