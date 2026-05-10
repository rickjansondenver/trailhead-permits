import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { verifyGatewayAuth } from "./gateway-auth";

const KEY = "test-key-abc123-def456-ghi789";
const ORIGINAL = process.env.THP_GATEWAY_KEY;

beforeEach(() => {
  process.env.THP_GATEWAY_KEY = KEY;
});

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.THP_GATEWAY_KEY;
  else process.env.THP_GATEWAY_KEY = ORIGINAL;
});

describe("verifyGatewayAuth", () => {
  it("accepts a valid bearer token", () => {
    const req = new Request("http://localhost/v1/x", {
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(verifyGatewayAuth(req)).toBe(true);
  });

  it("rejects a missing Authorization header", () => {
    const req = new Request("http://localhost/v1/x");
    expect(verifyGatewayAuth(req)).toBe(false);
  });

  it("rejects a wrong token", () => {
    const req = new Request("http://localhost/v1/x", {
      headers: { authorization: "Bearer not-the-real-key-not-the-real-key" },
    });
    expect(verifyGatewayAuth(req)).toBe(false);
  });

  it("rejects a malformed Authorization header (no Bearer scheme)", () => {
    const req = new Request("http://localhost/v1/x", {
      headers: { authorization: KEY },
    });
    expect(verifyGatewayAuth(req)).toBe(false);
  });
});
