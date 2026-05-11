// POST /api/intersect
//
// Body:
//   multipart/form-data with a file field named "gpx", OR
//   application/json with { gpx: string } containing raw GPX XML.
//
// Pipeline: GPX XML → 2D LineString (EPSG:4326) → ST_GeomFromGeoJSON →
// JOIN surface_management_agency on ST_Intersects → ordered segments.
//
// Response: JSON array of { mang_name, unit_nm, overlap_miles }, sorted by
// overlap_miles DESC. Raw query result — no reshaping. Rules engine in
// Round 2 will consume this shape.
//
// Error contract:
//   400 — GPX parse failed (malformed XML, no track/route, < 2 coords)
//         OR body shape wrong (missing field, bad content-type)
//   500 — DB error or other unexpected failure

import { NextResponse } from "next/server";
import { sql } from "@/lib/db/sql";
import { parseGpxToLineString, GpxParseError } from "@/lib/gpx/parse";
import { intersectSurfaceManagement } from "@/lib/gis/intersect";

export async function POST(request: Request): Promise<NextResponse> {
  let gpxXml: string;
  try {
    gpxXml = await extractGpx(request);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "invalid request body" },
      { status: 400 },
    );
  }

  let lineString;
  try {
    lineString = parseGpxToLineString(gpxXml);
  } catch (e) {
    if (e instanceof GpxParseError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    throw e;
  }

  const segments = await intersectSurfaceManagement(sql, lineString);
  return NextResponse.json(segments, { status: 200 });
}

async function extractGpx(request: Request): Promise<string> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.startsWith("multipart/form-data")) {
    const form = await request.formData();
    const file = form.get("gpx");
    if (!file) {
      throw new Error("multipart body missing required field 'gpx'");
    }
    if (typeof file === "string") {
      // Stringified file field — treat as raw XML.
      return file;
    }
    // File / Blob.
    return await file.text();
  }

  if (contentType.startsWith("application/json")) {
    const body = (await request.json()) as { gpx?: unknown } | unknown;
    if (
      !body ||
      typeof body !== "object" ||
      typeof (body as { gpx?: unknown }).gpx !== "string"
    ) {
      throw new Error("JSON body must contain a string field 'gpx'");
    }
    return (body as { gpx: string }).gpx;
  }

  throw new Error(
    `unsupported content-type: ${contentType || "(none)"}; expected multipart/form-data or application/json`,
  );
}
