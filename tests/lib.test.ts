import { describe, expect, test } from "bun:test";
import { signPayload, verifySignature } from "../src/lib/hmac";
import { generateTicketCode } from "../src/lib/ticket-code";

describe("ticket codes", () => {
  test("format: TKT- + 10 Crockford base32 chars (no I, L, O, U)", () => {
    for (let i = 0; i < 1000; i++) {
      expect(generateTicketCode()).toMatch(/^TKT-[0-9A-HJKMNP-TV-Z]{10}$/);
    }
  });

  test("10,000 codes are all distinct", () => {
    const codes = new Set(Array.from({ length: 10_000 }, generateTicketCode));
    expect(codes.size).toBe(10_000);
  });
});

describe("webhook signatures", () => {
  const secret = "s3cret";
  const body = '{"a":1}';
  const now = 1_700_000_000;
  const sig = signPayload(secret, now, body);
  const base = {
    secret,
    rawBody: body,
    timestamp: String(now),
    toleranceSeconds: 300,
    nowSeconds: now,
  };

  test("accepts a valid signature, with or without the sha256= prefix", () => {
    expect(verifySignature({ ...base, signature: sig })).toBe(true);
    expect(verifySignature({ ...base, signature: `sha256=${sig}` })).toBe(true);
  });

  test("rejects wrong secret, altered body, malformed or missing values", () => {
    expect(verifySignature({ ...base, secret: "other", signature: sig })).toBe(false);
    expect(verifySignature({ ...base, rawBody: '{"a":2}', signature: sig })).toBe(false);
    expect(verifySignature({ ...base, signature: "zz" })).toBe(false);
    expect(verifySignature({ ...base, signature: undefined })).toBe(false);
    expect(verifySignature({ ...base, timestamp: "abc", signature: sig })).toBe(false);
  });

  test("rejects timestamps outside the tolerance window, in either direction", () => {
    expect(verifySignature({ ...base, signature: sig, nowSeconds: now + 301 })).toBe(false);
    expect(verifySignature({ ...base, signature: sig, nowSeconds: now - 301 })).toBe(false);
    expect(verifySignature({ ...base, signature: sig, nowSeconds: now + 299 })).toBe(true);
  });
});
