import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  availability,
  createBuyer,
  createEvent,
  invariantViolations,
  order,
  resetDb,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

describe("max 4 tickets per buyer per event", () => {
  test("counts across orders and ticket kinds; the 5th ticket is refused", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 2 }])).status).toBe(
      201,
    );
    expect((await order(buyer.token, event.id, [{ kind: "VIP", quantity: 1 }])).status).toBe(201);

    const fifth = await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 2 }]);
    expect(fifth.status).toBe(409);
    expect(fifth.body.error).toMatchObject({
      code: "TICKET_LIMIT_EXCEEDED",
      details: { max: 4, held: 3, requested: 2 },
    });
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 1 }])).status).toBe(
      201,
    );
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 1 }])).status).toBe(
      409,
    );
  });

  test("PAID orders count toward the limit", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 4 }])).body.order;
    await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    expect((await order(buyer.token, event.id)).status).toBe(409);
  });

  test("CANCELLED orders do not count", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 4 }])).body.order;
    await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 4 }])).status).toBe(
      201,
    );
  });

  test("the limit is per event", async () => {
    const e1 = await createEvent();
    const e2 = await createEvent();
    const buyer = await createBuyer();
    expect((await order(buyer.token, e1.id, [{ kind: "REGULAR", quantity: 4 }])).status).toBe(201);
    expect((await order(buyer.token, e2.id, [{ kind: "REGULAR", quantity: 4 }])).status).toBe(201);
  });

  test("two simultaneous orders of 3 by the same buyer: exactly one succeeds", async () => {
    const event = await createEvent({ regular: 50 });
    const buyer = await createBuyer();
    const results = await Promise.all([
      order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 3 }]),
      order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 3 }]),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe("TICKET_LIMIT_EXCEEDED");
    expect(await availability(event.id)).toEqual({ REGULAR: 47, VIP: 10 });
  });

  test("20 simultaneous single-ticket orders by one buyer: exactly 4 succeed", async () => {
    const event = await createEvent({ regular: 50 });
    const buyer = await createBuyer();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => order(buyer.token, event.id)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(4);
    expect(results.filter((r) => r.body.error?.code === "TICKET_LIMIT_EXCEEDED")).toHaveLength(16);
    expect(await availability(event.id)).toEqual({ REGULAR: 46, VIP: 10 });
  });
});
