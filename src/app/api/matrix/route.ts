// POST /api/matrix
//
// Body:
//   multipart/form-data with a file field "gpx" and a JSON-string field "profile", OR
//   application/json with { gpx: string, profile: TripProfile }
//
// Pipeline: GPX -> LineString -> intersect SMA + poi_library + tribal_lar +
// states crossed -> resolve agency_unit_codes via shim -> evaluate rules ->
// materialize matrix rows + derived post-pass -> MatrixOutput JSON.
//
// Error contract:
//   400 — GPX parse failed, profile validation failed, or request shape wrong
//   500 — DB error, registry load error, or other unexpected failure

import { NextResponse } from "next/server";
import { GpxParseError } from "@/lib/gpx/parse";
import { runMatrix } from "@/lib/rules/engine";
import { TripProfileSchema } from "@/lib/schemas/trip-profile";

interface ExtractedBody {
  gpx: string;
  profile: unknown;
}

export async function POST(request: Request): Promise<NextResponse> {
  let extracted: ExtractedBody;
  try {
    extracted = await extractBody(request);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "invalid request body" },
      { status: 400 },
    );
  }

  const profileResult = TripProfileSchema.safeParse(extracted.profile);
  if (!profileResult.success) {
    return NextResponse.json(
      {
        error: "TripProfile validation failed",
        issues: profileResult.error.issues,
      },
      { status: 400 },
    );
  }

  try {
    const output = await runMatrix(profileResult.data, extracted.gpx);
    return NextResponse.json(output, { status: 200 });
  } catch (e) {
    if (e instanceof GpxParseError) {
      return NextResponse.json({ error: e.message }, { status: 400 });
    }
    throw e;
  }
}

async function extractBody(request: Request): Promise<ExtractedBody> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.startsWith("multipart/form-data")) {
    const form = await request.formData();
    const gpxField = form.get("gpx");
    if (!gpxField) {
      throw new Error("multipart body missing required field 'gpx'");
    }
    const gpx =
      typeof gpxField === "string" ? gpxField : await gpxField.text();
    const profileField = form.get("profile");
    if (typeof profileField !== "string") {
      throw new Error(
        "multipart body missing required field 'profile' (JSON-stringified TripProfile)",
      );
    }
    let profile: unknown;
    try {
      profile = JSON.parse(profileField);
    } catch (e) {
      throw new Error(
        `multipart 'profile' field is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return { gpx, profile };
  }

  if (contentType.startsWith("application/json")) {
    const body = (await request.json()) as
      | { gpx?: unknown; profile?: unknown }
      | unknown;
    if (!body || typeof body !== "object") {
      throw new Error("JSON body must be an object with `gpx` and `profile`");
    }
    const b = body as { gpx?: unknown; profile?: unknown };
    if (typeof b.gpx !== "string") {
      throw new Error("JSON body must contain a string field 'gpx'");
    }
    if (!b.profile || typeof b.profile !== "object") {
      throw new Error("JSON body must contain an object field 'profile'");
    }
    return { gpx: b.gpx, profile: b.profile };
  }

  throw new Error(
    `unsupported content-type: ${contentType || "(none)"}; expected multipart/form-data or application/json`,
  );
}
