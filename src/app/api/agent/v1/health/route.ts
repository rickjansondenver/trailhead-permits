// PUBLIC health probe for the agent gateway. No auth — used by uptime checks and Manus pre-flight.
import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    ok: true,
    version: "0.1.0",
    timestamp: new Date().toISOString(),
  });
}
