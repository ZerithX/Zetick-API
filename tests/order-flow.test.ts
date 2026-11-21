import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  availability,
  createBuyer,
  createEvent,
  invariantViolations,
  order,
  resetDb,
  ticketCount,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

describe("order → pay → tickets (happy path)", () => {
  test("full flow", async () => {
    const event = await createEvent({ regular: 10, vip: 5 });
    const buyer = await createBuyer();

    // 1. Order: PENDING, holds quota for 15 minutes
    const placed = await order(buyer.token, event.id, [
      { kind: "VIP", quantity: 1 },
      { kind: "REGULAR", quantity: 2 },
    ]);
    expect(placed.status).toBe(201);
    const o = placed.body.order;
    expect(o).toMatchObject({
      status: "PENDING",
      ticketCount: 3,
      totalAmount: 700_000,
      tickets: [],
    });
    const holdMs = new Date(o.expiresAt).getTime() - new Date(o.createdAt).getTime();
    expect(Math.round(holdMs / 60_000)).toBe(15);
    expect(await availability(event.id)).toEqual({ REGULAR: 8, VIP: 4 });

    // 2. Pay (simulated)
    const paid = await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    expect(paid.status).toBe(200);
    expect(paid.body.order.status).toBe("PAID");
    expect(paid.body.order.paidAt).toBeTruthy();

    // 3. Tickets: one per seat, unique codes, numbered 1..N with REGULAR first
    const tickets = paid.body.order.tickets;
    expect(tickets.map((t: { seq: number; kind: string }) => `${t.seq}:${t.kind}`)).toEqual([
      "1:REGULAR",
      "2:REGULAR",
      "3:VIP",
    ]);
    const codes = tickets.map((t: { code: string }) => t.code);
    expect(new Set(codes).size).toBe(3);
    for (const code of codes) expect(code).toMatch(/^TKT-[0-9A-HJKMNP-TV-Z]{10}$/);

    // Quota stays consumed after payment
    expect(await availability(event.id)).toEqual({ REGULAR: 8, VIP: 4 });

    // 4. History and tickets
    const history = await api("GET", "/orders", { token: buyer.token });
    expect(history.body.orders).toHaveLength(1);
    expect(history.body.orders[0]).toMatchObject({
      id: o.id,
      status: "PAID",
      eventName: "Test Event",
    });
    expect(history.body.orders[0].items).toHaveLength(2);

    const mine = await api("GET", "/tickets", { token: buyer.token });
    expect(mine.body.tickets.map((t: { code: string }) => t.code).sort()).toEqual(
      [...codes].sort(),
    );
    expect(mine.body.tickets[0].event).toMatchObject({ id: event.id, name: "Test Event" });
  });

  test("paying twice does not issue tickets twice", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 2 }])).body.order;

    const first = await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    const second = await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    expect(second.status).toBe(200);
    expect(second.body.order.tickets).toEqual(first.body.order.tickets);
    expect(await ticketCount(o.id)).toBe(2);
  });

  test("10 concurrent pay requests issue exactly one set of tickets", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 3 }])).body.order;

    const results = await Promise.all(
      Array.from({ length: 10 }, () => api("POST", `/orders/${o.id}/pay`, { token: buyer.token })),
    );
    expect(results.every((r) => r.status === 200 && r.body.order.status === "PAID")).toBe(true);
    expect(await ticketCount(o.id)).toBe(3);
  });

  test("buyers only ever see their own orders and tickets", async () => {
    const event = await createEvent();
    const alice = await createBuyer();
    const bob = await createBuyer();
    const o = (await order(alice.token, event.id)).body.order;
    await api("POST", `/orders/${o.id}/pay`, { token: alice.token });

    expect((await api("GET", `/orders/${o.id}`, { token: bob.token })).status).toBe(404);
    expect((await api("POST", `/orders/${o.id}/pay`, { token: bob.token })).status).toBe(404);
    expect((await api("GET", "/orders", { token: bob.token })).body.orders).toEqual([]);
    expect((await api("GET", "/tickets", { token: bob.token })).body.tickets).toEqual([]);
  });

  test("order validation: 1–4 tickets, known kinds only", async () => {
    const event = await createEvent({ regular: 10, vip: 0 });
    const buyer = await createBuyer();
    expect((await order(buyer.token, event.id, [])).status).toBe(400);
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 5 }])).status).toBe(
      400,
    );
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 0 }])).status).toBe(
      400,
    );
    const noVip = await order(buyer.token, event.id, [{ kind: "VIP", quantity: 1 }]);
    expect(noVip.status).toBe(400);
  });
});
