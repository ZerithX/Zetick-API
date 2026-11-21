/**
 * Load test / demo: N buyers order 1 ticket each, all at the same moment, for an event
 * with Q seats. Expected: exactly Q orders succeed, N - Q get SOLD_OUT, never oversold.
 *
 *   bun scripts/loadtest.ts [--url http://localhost:8080/api] [--buyers 200] [--quota 100] [--no-pay]
 *
 * Inside Docker:  docker compose exec api bun scripts/loadtest.ts
 *
 * Goes through the public HTTP API only (register, login, create event, order, pay), by
 * default via the nginx gateway, so orders are spread over every API replica.
 * nginx rate-limits per client IP; a 429 never reaches the app, so it is safe to retry and
 * this script does (honouring Retry-After), like a well-behaved client.
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    url: { type: "string", default: process.env.API_URL ?? "http://localhost:8080/api" },
    buyers: { type: "string", default: "200" },
    quota: { type: "string", default: "100" },
    "no-pay": { type: "boolean", default: false },
  },
});
const BASE = values.url;
const BUYERS = Number(values.buyers);
const QUOTA = Number(values.quota);
const ORGANIZER_EMAIL = process.env.ORGANIZER_EMAIL;
const ORGANIZER_PASSWORD = process.env.ORGANIZER_PASSWORD;
if (!ORGANIZER_EMAIL || !ORGANIZER_PASSWORD) {
  console.error("ORGANIZER_EMAIL and ORGANIZER_PASSWORD must be set (copy .env.example to .env)");
  process.exit(1);
}

interface Res {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: script reads arbitrary JSON
  body: any;
  /** Which API replica answered (X-Upstream header set by nginx), if any. */
  upstream?: string;
}
let rateLimitedRetries = 0;
async function call(method: string, path: string, token?: string, body?: unknown): Promise<Res> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 30) {
      rateLimitedRetries++;
      const wait = Number(res.headers.get("retry-after") ?? 1) * 1000;
      await Bun.sleep(wait + Math.random() * 500);
      continue;
    }
    return {
      status: res.status,
      body: await res.json(),
      upstream: res.headers.get("x-upstream") ?? undefined,
    };
  }
}
function must(res: Res, expected: number, what: string): Res {
  if (res.status !== expected) {
    console.error(`${what} failed: HTTP ${res.status} ${JSON.stringify(res.body)}`);
    process.exit(1);
  }
  return res;
}
async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

// ---- setup -----------------------------------------------------------------------------
console.log(`Load test against ${BASE}: ${BUYERS} buyers, ${QUOTA} seats\n`);
const organizer = must(
  await call("POST", "/auth/login", undefined, {
    email: ORGANIZER_EMAIL,
    password: ORGANIZER_PASSWORD,
  }),
  200,
  "organizer login",
).body.token as string;

const event = must(
  await call("POST", "/events", organizer, {
    name: `Load test ${new Date().toISOString()}`,
    venue: "Load Test Arena",
    startsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    ticketTypes: [{ kind: "REGULAR", price: 150_000, quota: QUOTA }],
  }),
  201,
  "create event",
).body.event;

console.log(`registering ${BUYERS} buyers (nginx limits /auth per IP, so this takes a moment)...`);
const run = Date.now().toString(36);
const tokens = await inBatches(
  Array.from({ length: BUYERS }, (_, i) => i),
  25,
  async (i) =>
    must(
      await call("POST", "/auth/register", undefined, {
        email: `load-${run}-${i}@example.com`,
        name: `Load Buyer ${i}`,
        password: "password123",
      }),
      201,
      "register buyer",
    ).body.token as string,
);
console.log(`setup: event ${event.id}, ${tokens.length} buyers registered`);

// ---- the burst: every request is in flight before any response is awaited -------------
const retriesBeforeBurst = rateLimitedRetries;
const started = performance.now();
const results = await Promise.all(
  tokens.map((t) =>
    call("POST", `/events/${event.id}/orders`, t, { items: [{ kind: "REGULAR", quantity: 1 }] }),
  ),
);
const burstMs = performance.now() - started;
const burstRetries = rateLimitedRetries - retriesBeforeBurst;
const replicas = new Map<string, number>();
for (const r of results) {
  const key = r.upstream ?? "(direct, no gateway)";
  replicas.set(key, (replicas.get(key) ?? 0) + 1);
}

const created = results.flatMap((r, i) => (r.status === 201 ? [{ token: tokens[i], r }] : []));
const byOutcome = new Map<string, number>();
for (const r of results) {
  const key = r.status === 201 ? "201 CREATED" : `${r.status} ${r.body.error?.code ?? "?"}`;
  byOutcome.set(key, (byOutcome.get(key) ?? 0) + 1);
}
const after = (await call("GET", `/events/${event.id}`)).body.event.ticketTypes[0];

// ---- pay every successful order (concurrently) and count tickets -----------------------
let ticketsIssued: number | undefined;
if (!values["no-pay"]) {
  const paid = await Promise.all(
    created.map(({ token, r }) => call("POST", `/orders/${r.body.order.id}/pay`, token)),
  );
  ticketsIssued = paid.reduce((n, p) => n + (p.body.order?.tickets?.length ?? 0), 0);
}

// ---- report ----------------------------------------------------------------------------
const rows: [string, string | number][] = [
  ["concurrent order requests", BUYERS],
  ["seats (quota)", QUOTA],
  ...[...byOutcome.entries()].sort().map(([k, v]): [string, number] => [`  -> ${k}`, v]),
  ["available after burst", after.available],
  ["tickets issued after paying", ticketsIssued ?? "(skipped)"],
  ["burst wall time", `${burstMs.toFixed(0)} ms`],
  ["429 retries during burst", burstRetries],
  ["order requests served by", ""],
  ...[...replicas.entries()].sort().map(([k, v]): [string, number] => [`  -> ${k}`, v]),
];
const width = Math.max(...rows.map(([k]) => k.length));
console.log(`\n${"-".repeat(width + 12)}`);
for (const [k, v] of rows) console.log(`${k.padEnd(width)}  ${String(v).padStart(8)}`);
console.log("-".repeat(width + 12));

const expectedSold = Math.min(QUOTA, BUYERS);
const ok =
  created.length === expectedSold &&
  after.available === QUOTA - expectedSold &&
  (ticketsIssued === undefined || ticketsIssued === expectedSold) &&
  results.every((r) => r.status === 201 || r.body.error?.code === "SOLD_OUT");
console.log(
  ok
    ? `PASS: exactly ${expectedSold} sold, ${BUYERS - expectedSold} refused, never oversold`
    : "FAIL: counts do not match the quota",
);
process.exit(ok ? 0 : 1);
