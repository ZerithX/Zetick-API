import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db, sqlClient } from "../src/db/client";
import { users } from "../src/db/schema";
import { SIGNATURE_HEADER, signPayload, TIMESTAMP_HEADER } from "../src/lib/hmac";
import { hashPassword } from "../src/modules/auth/service";
import { issueToken } from "../src/modules/auth/token";

export const app = createApp();
export { db, sqlClient };

export interface ApiResponse {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test assertions read arbitrary JSON
  body: any;
}

/** In-process HTTP call through the real Hono app (routing, middleware, validation). */
export async function api(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...options.headers,
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const body =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const res = await app.request(path, { method, headers, body });
  return { status: res.status, body: await res.json() };
}

export async function resetDb(): Promise<void> {
  await db.execute(
    sql`TRUNCATE tickets, payments, order_items, orders, ticket_types, events, users CASCADE`,
  );
}

let passwordHash: Promise<string> | undefined;
let userSeq = 0;

/** Insert users directly (one shared hash) and mint tokens: fast enough for 200 buyers. */
export async function createUsers(count: number, role: "BUYER" | "ORGANIZER" = "BUYER") {
  passwordHash ??= hashPassword("password123");
  const hash = await passwordHash;
  const rows = await db
    .insert(users)
    .values(
      Array.from({ length: count }, () => {
        const n = ++userSeq;
        return {
          email: `user${n}-${Date.now()}@test.io`,
          name: `User ${n}`,
          passwordHash: hash,
          role,
        };
      }),
    )
    .returning({ id: users.id, role: users.role, email: users.email });
  return Promise.all(rows.map(async (u) => ({ ...u, token: (await issueToken(u)).token })));
}

export async function createBuyer() {
  const [buyer] = await createUsers(1);
  if (!buyer) throw new Error("no buyer");
  return buyer;
}

export async function createOrganizer() {
  const [organizer] = await createUsers(1, "ORGANIZER");
  if (!organizer) throw new Error("no organizer");
  return organizer;
}

/** Create an event through the API. Pass 0 to omit a ticket kind. */
export async function createEvent(quota: { regular?: number; vip?: number } = {}) {
  const organizer = await createOrganizer();
  const ticketTypes = [
    { kind: "REGULAR", price: 100_000, quota: quota.regular ?? 100 },
    { kind: "VIP", price: 500_000, quota: quota.vip ?? 10 },
  ].filter((t) => t.quota > 0);
  const res = await api("POST", "/events", {
    token: organizer.token,
    body: {
      name: "Test Event",
      venue: "Test Hall",
      startsAt: "2030-01-01T19:00:00+07:00",
      ticketTypes,
    },
  });
  if (res.status !== 201) throw new Error(`createEvent failed: ${JSON.stringify(res.body)}`);
  return res.body.event as { id: string; ticketTypes: { id: string; kind: string }[] };
}

export type Items = { kind: "REGULAR" | "VIP"; quantity: number }[];

export function order(
  token: string,
  eventId: string,
  items: Items = [{ kind: "REGULAR", quantity: 1 }],
) {
  return api("POST", `/events/${eventId}/orders`, { token, body: { items } });
}

export async function availability(eventId: string): Promise<Record<string, number>> {
  const res = await api("GET", `/events/${eventId}`);
  return Object.fromEntries(
    res.body.event.ticketTypes.map((t: { kind: string; available: number }) => [
      t.kind,
      t.available,
    ]),
  );
}

/** Pretend the 15-minute hold ran out, without waiting 15 minutes. */
export async function backdate(orderId: string): Promise<void> {
  await sqlClient`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = ${orderId}`;
}

export async function ticketCount(orderId: string): Promise<number> {
  const [row] = await sqlClient`SELECT count(*)::int AS n FROM tickets WHERE order_id = ${orderId}`;
  return row?.n ?? 0;
}

/** Deliver a webhook signed exactly like the real provider would. */
export function webhook(
  payload: Record<string, unknown>,
  options: {
    secret?: string;
    timestamp?: number;
    unsigned?: boolean;
    tamper?: (raw: string) => string;
  } = {},
) {
  const raw = JSON.stringify(payload);
  const ts = options.timestamp ?? Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = options.unsigned
    ? {}
    : {
        [TIMESTAMP_HEADER]: String(ts),
        [SIGNATURE_HEADER]: signPayload(options.secret ?? config.WEBHOOK_SECRET, ts, raw),
      };
  return api("POST", "/webhooks/payment", {
    headers,
    raw: options.tamper ? options.tamper(raw) : raw,
  });
}

export const newEventId = () => `evt_${crypto.randomUUID()}`;

/**
 * Global consistency check, asserted after every scenario:
 * - every ticket type's `available` equals quota minus seats held by PENDING/PAID orders
 * - every PAID order has exactly ticket_count tickets; no other order has any
 * - every recorded payment has an outcome
 */
export async function invariantViolations() {
  const [row] = await sqlClient`
    SELECT
      (SELECT count(*) FROM ticket_types t
        WHERE t.available <> t.quota - coalesce((
          SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.ticket_type_id = t.id AND o.status IN ('PENDING', 'PAID')), 0))::int AS quota,
      (SELECT count(*) FROM orders o
        WHERE (SELECT count(*) FROM tickets t WHERE t.order_id = o.id)
              <> CASE WHEN o.status = 'PAID' THEN o.ticket_count ELSE 0 END)::int AS tickets,
      (SELECT count(*) FROM payments WHERE outcome IS NULL)::int AS payments`;
  return row;
}
