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

describe("cancel before payment", () => {
  test("cancelling returns the quota immediately", async () => {
    const event = await createEvent({ regular: 2, vip: 1 });
    const buyer = await createBuyer();
    const o = (
      await order(buyer.token, event.id, [
        { kind: "REGULAR", quantity: 2 },
        { kind: "VIP", quantity: 1 },
      ])
    ).body.order;
    expect(await availability(event.id)).toEqual({ REGULAR: 0, VIP: 0 });

    const res = await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    expect(res.status).toBe(200);
    expect(res.body.order).toMatchObject({ status: "CANCELLED" });
    expect(res.body.order.cancelledAt).toBeTruthy();
    expect(await availability(event.id)).toEqual({ REGULAR: 2, VIP: 1 });

    // The freed seats are immediately sellable to someone else
    const other = await createBuyer();
    expect((await order(other.token, event.id, [{ kind: "REGULAR", quantity: 2 }])).status).toBe(
      201,
    );
  });

  test("cancelling twice → 409, and quota is not returned twice", async () => {
    const event = await createEvent({ regular: 3 });
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;
    await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });

    const again = await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("ORDER_NOT_PENDING");
    expect(await availability(event.id)).toEqual({ REGULAR: 3, VIP: 10 });
  });

  test("10 concurrent cancels of one order return the quota exactly once", async () => {
    const event = await createEvent({ regular: 3 });
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 2 }])).body.order;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api("POST", `/orders/${o.id}/cancel`, { token: buyer.token }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await availability(event.id)).toEqual({ REGULAR: 3, VIP: 10 });
  });

  test("a PAID order cannot be cancelled", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;
    await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });

    const res = await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "ORDER_NOT_PENDING",
      details: { status: "PAID" },
    });
  });

  test("cancel racing pay: exactly one wins, never both", async () => {
    const event = await createEvent({ regular: 5 });
    for (let i = 0; i < 10; i++) {
      const buyer = await createBuyer();
      const o = (await order(buyer.token, event.id)).body.order;
      const [cancel, pay] = await Promise.all([
        api("POST", `/orders/${o.id}/cancel`, { token: buyer.token }),
        api("POST", `/orders/${o.id}/pay`, { token: buyer.token }),
      ]);
      expect([cancel.status, pay.status].filter((s) => s === 200)).toHaveLength(1);
    }
    // afterEach invariant check proves quota and tickets stayed consistent in every race
  });

  test("another buyer's order → 404", async () => {
    const event = await createEvent();
    const owner = await createBuyer();
    const intruder = await createBuyer();
    const o = (await order(owner.token, event.id)).body.order;
    expect((await api("POST", `/orders/${o.id}/cancel`, { token: intruder.token })).status).toBe(
      404,
    );
  });
});
