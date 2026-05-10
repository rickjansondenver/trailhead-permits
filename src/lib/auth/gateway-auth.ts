// Bearer token middleware that verifies the THP_GATEWAY_KEY for Manus agent calls.
import { timingSafeEqual } from "node:crypto";

export function verifyGatewayAuth(request: Request): boolean {
  const expected = process.env.THP_GATEWAY_KEY;
  if (!expected) return false;

  const header = request.headers.get("authorization");
  if (!header) return false;

  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;

  const provided = match[1];
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on length mismatch; short-circuit defends against that
  // while still being constant-time *for equal-length inputs*, which is what matters
  // (an attacker can already learn key length from a length-mismatch rejection).
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type Handler = (request: Request) => Response | Promise<Response>;

export function withGatewayAuth(handler: Handler): Handler {
  return async (request) => {
    if (!verifyGatewayAuth(request)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(request);
  };
}
