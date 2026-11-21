/**
 * Simulated payment provider: sends a signed webhook to POST /webhooks/payment.
 *
 *   bun scripts/pay.ts <orderId> [options]
 *
 * Options:
 *   --amount <n>    amount captured (default: the order's total, read from the DB)
 *   --fail          report a failed charge (status FAILED)
 *   --twice         deliver the same notification twice (same event_id): idempotency demo
 *   --event-id <s>  provider notification id (default: random evt_...)
 *   --url <url>     API base URL (default: $API_URL or http://localhost:8080/api, the nginx gateway)
 *
 * Inside Docker:  docker compose exec api bun scripts/pay.ts <orderId> --twice
 */
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { config } from "../src/config";
import { db, sqlClient } from "../src/db/client";
import { orders } from "../src/db/schema";
import { SIGNATURE_HEADER, signPayload, TIMESTAMP_HEADER } from "../src/lib/hmac";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    amount: { type: "string" },
    fail: { type: "boolean", default: false },
    twice: { type: "boolean", default: false },
    "event-id": { type: "string" },
    url: { type: "string", default: process.env.API_URL ?? "http://localhost:8080/api" },
  },
});

const orderId = positionals[0];
if (!orderId) {
  console.error("usage: bun scripts/pay.ts <orderId> [--amount n] [--fail] [--twice]");
  process.exit(1);
}

let amount = values.amount === undefined ? undefined : Number(values.amount);
if (amount === undefined) {
  const [order] = await db
    .select({ total: orders.totalAmount })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!order) {
    console.error(`order ${orderId} not found`);
    process.exit(1);
  }
  amount = order.total;
}
await sqlClient.end();

const body = JSON.stringify({
  event_id: values["event-id"] ?? `evt_${crypto.randomUUID()}`,
  order_id: orderId,
  amount,
  status: values.fail ? "FAILED" : "SUCCESS",
  provider_ref: `sim_${Date.now()}`,
});

const deliveries = values.twice ? 2 : 1;
for (let i = 1; i <= deliveries; i++) {
  const timestamp = Math.floor(Date.now() / 1000);
  const res = await fetch(`${values.url}/webhooks/payment`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [TIMESTAMP_HEADER]: String(timestamp),
      [SIGNATURE_HEADER]: signPayload(config.WEBHOOK_SECRET, timestamp, body),
    },
    body,
  });
  console.log(`delivery ${i}/${deliveries} -> HTTP ${res.status}`, await res.text());
}
