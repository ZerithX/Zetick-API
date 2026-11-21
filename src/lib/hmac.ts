import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signature scheme (modelled on Stripe/Xendit-style providers):
 *
 *   X-Webhook-Timestamp: <unix seconds>
 *   X-Webhook-Signature: hex(HMAC_SHA256(secret, `${timestamp}.${rawBody}`))
 *
 * Signing the timestamp together with the body stops an attacker from replaying an old,
 * validly signed delivery outside the tolerance window.
 */
export const SIGNATURE_HEADER = "X-Webhook-Signature";
export const TIMESTAMP_HEADER = "X-Webhook-Timestamp";

export function signPayload(secret: string, timestamp: number | string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function verifySignature(options: {
  secret: string;
  rawBody: string;
  timestamp: string | undefined;
  signature: string | undefined;
  toleranceSeconds: number;
  nowSeconds?: number;
}): boolean {
  const { secret, rawBody, timestamp, signature, toleranceSeconds } = options;
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > toleranceSeconds) return false;

  const expected = Buffer.from(signPayload(secret, timestamp, rawBody), "hex");
  const given = Buffer.from(signature.replace(/^sha256=/, ""), "hex");
  // Constant-time compare; length check first because timingSafeEqual requires equal lengths.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
