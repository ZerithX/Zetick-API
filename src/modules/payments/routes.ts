import { Hono } from "hono";
import { config } from "../../config";
import { AppError } from "../../lib/errors";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from "../../lib/hmac";
import type { AppEnv } from "../../types";
import { paymentWebhookSchema } from "./schemas";
import { applyPayment } from "./service";

/**
 * Mounted under /webhooks. Authenticated by HMAC signature, not JWT.
 *
 * Any correctly signed, well-formed notification gets 200, including duplicates, late
 * payments and failures, because a non-2xx would only make the provider retry forever.
 * The `outcome` field tells what happened.
 */
export const webhookRoutes = new Hono<AppEnv>().post("/payment", async (c) => {
  // Verify against the exact bytes received; re-serialised JSON would not match.
  const rawBody = await c.req.text();
  const valid = verifySignature({
    secret: config.WEBHOOK_SECRET,
    rawBody,
    timestamp: c.req.header(TIMESTAMP_HEADER),
    signature: c.req.header(SIGNATURE_HEADER),
    toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS,
  });
  if (!valid) {
    // Security-relevant event: someone without the secret is calling the payment webhook.
    console.warn(
      `[webhook] rejected: bad signature (x-real-ip=${c.req.header("X-Real-IP") ?? "-"})`,
    );
    throw new AppError("UNAUTHORIZED", "Invalid webhook signature");
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new AppError("VALIDATION_ERROR", "Request body must be valid JSON");
  }
  const parsed = paymentWebhookSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", "Invalid webhook payload", parsed.error.issues);
  }
  const body = parsed.data;

  const result = await applyPayment({
    orderId: body.order_id,
    idempotencyKey: body.event_id,
    amount: body.amount,
    status: body.status,
    providerRef: body.provider_ref,
    payload: json,
  });
  return c.json({ received: true, ...result });
});
