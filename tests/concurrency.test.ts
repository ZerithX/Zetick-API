import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  availability,
  createEvent,
  createUsers,
  invariantViolations,
  order,
  resetDb,
  sqlClient,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

describe("200 concurrent orders for 100 tickets", () => {
  test(
    "exactly 100 sold, 100 SOLD_OUT, never oversold",
    async () => {
      const event = await createEvent({ regular: 100, vip: 0 });
      const buyers = await createUsers(200);

      // Fire all 200 requests at once.
      const results = await Promise.all(buyers.map((b) => order(b.token, event.id)));

      const created = results.filter((r) => r.status === 201);
      const soldOut = results.filter((r) => r.status === 409 && r.body.error.code === "SOLD_OUT");
      expect(created).toHaveLength(100);
      expect(soldOut).toHaveLength(100);
      expect(await availability(event.id)).toEqual({ REGULAR: 0 });

      // Pay every successful order concurrently → exactly 100 tickets exist
      const paid = await Promise.all(
        created.map((r, i) => {
          const owner = buyers[results.indexOf(r)];
          if (!owner) throw new Error(`no owner for result ${i}`);
          return api("POST", `/orders/${r.body.order.id}/pay`, { token: owner.token });
        }),
      );
      expect(paid.every((p) => p.status === 200)).toBe(true);

      const [db] = await sqlClient`
        SELECT
          (SELECT count(*) FROM tickets)::int AS tickets,
          (SELECT count(DISTINCT code) FROM tickets)::int AS unique_codes,
          (SELECT count(*) FROM orders WHERE status = 'PAID')::int AS paid_orders`;
      expect(db).toEqual({ tickets: 100, unique_codes: 100, paid_orders: 100 });
    },
    { timeout: 60_000 },
  );

  test(
    "mixed quantities (1–4), two ticket kinds: sold never exceeds quota",
    async () => {
      const event = await createEvent({ regular: 100, vip: 30 });
      const buyers = await createUsers(200);
      const requests = buyers.map((b, i) => ({
        token: b.token,
        kind: (i % 3 === 0 ? "VIP" : "REGULAR") as "VIP" | "REGULAR",
        quantity: (i % 4) + 1,
      }));
      const results = await Promise.all(
        requests.map((r) => order(r.token, event.id, [{ kind: r.kind, quantity: r.quantity }])),
      );
      expect(results.every((r) => r.status === 201 || r.body.error?.code === "SOLD_OUT")).toBe(
        true,
      );

      const rows = await sqlClient`
        SELECT t.kind, t.quota, t.available, coalesce(sum(oi.quantity), 0)::int AS sold
        FROM ticket_types t LEFT JOIN order_items oi ON oi.ticket_type_id = t.id
        WHERE t.event_id = ${event.id}
        GROUP BY t.id`;
      for (const row of rows) {
        expect(row.sold).toBeLessThanOrEqual(row.quota);
        expect(row.available).toBe(row.quota - row.sold);

        // No seat was wrongly refused: availability only ever shrinks in this test, so
        // whatever is left must be smaller than every request of that kind that was refused.
        const refused = requests.filter(
          (r, i) => r.kind === row.kind && results[i]?.status === 409,
        );
        if (refused.length > 0) {
          expect(row.available).toBeLessThan(Math.min(...refused.map((r) => r.quantity)));
        }
      }
    },
    { timeout: 60_000 },
  );
});
