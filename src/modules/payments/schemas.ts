import { z } from "zod";
import { paymentStatus } from "../../db/schema";

/** Body the (simulated) payment provider POSTs to /webhooks/payment. */
export const paymentWebhookSchema = z.object({
  /** Provider's unique id for this notification. Redeliveries reuse it: our idempotency key. */
  event_id: z.string().trim().min(1).max(200),
  order_id: z.uuid(),
  /** Amount actually captured, in IDR. */
  amount: z.number().int().min(0),
  status: z.enum(paymentStatus.enumValues),
  provider_ref: z.string().trim().max(200).optional(),
});

export type PaymentWebhook = z.infer<typeof paymentWebhookSchema>;
