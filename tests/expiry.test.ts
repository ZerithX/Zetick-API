import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startSweeper } from "../src/jobs/sweeper";
import { expireDueOrders } from "../src/modules/orders/expiry";
import {
  api,
  availability,
  backdate,
  createBuyer,
  createEvent,
  invariantViolations,
  newEventId,
  order,
  resetDb,
  ticketCount,
  webhook,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await Bun.sleep(50);
  }
  return false;
}

describe("15-minute expiry", () => {
  test("an order still inside its hold is not expired", async () => {
    const event = await createEvent({ regular: 5 });
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;

    expect(await expireDueOrders()).toBe(0);
    expect((await api("GET", `/orders/${o.id}`, { token: buyer.token })).body.order.status).toBe(
      "PENDING",
    );
  });

  test("an unpaid order past its hold is EXPIRED and its quota returns", async () => {
    const event = await createEvent({ regular: 5, vip: 2 });
    const buyer = await createBuyer();
    const o = (
      await order(buyer.token, event.id, [
        { kind: "REGULAR", quantity: 2 },
        { kind: "VIP", quantity: 2 },
      ])
    ).body.order;
    expect(await availability(event.id)).toEqual({ REGULAR: 3, VIP: 0 });

    await backdate(o.id);
    expect(await expireDueOrders()).toBe(1);

    const after = (await api("GET", `/orders/${o.id}`, { token: buyer.token })).body.order;
    expect(after.status).toBe("EXPIRED");
    expect(after.expiredAt).toBeTruthy();
    expect(await availability(event.id)).toEqual({ REGULAR: 5, VIP: 2 });

    // Idempotent: running again changes nothing (quota is not returned twice)
    expect(await expireDueOrders()).toBe(0);
    expect(await availability(event.id)).toEqual({ REGULAR: 5, VIP: 2 });
  });

  test("the real background sweeper picks up an overdue order on its own", async () => {
    const event = await createEvent({ regular: 1, vip: 0 });
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;
    await backdate(o.id);

    const stop = startSweeper(100);
    try {
      const expired = await waitFor(
        async () =>
          (await api("GET", `/orders/${o.id}`, { token: buyer.token })).body.order.status ===
          "EXPIRED",
        3_000,
      );
      expect(expired).toBe(true);
      expect(await availability(event.id)).toEqual({ REGULAR: 1 });
    } finally {
      stop();
    }
  });

  test("paying after expiry is refused and issues no tickets", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;
    await backdate(o.id);

    // Before the sweeper has run (order still says PENDING in the DB)
    const manual = await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    expect(manual.status).toBe(409);
    expect(manual.body.error.code).toBe("ORDER_EXPIRED");

    const late = await webhook({
      event_id: newEventId(),
      order_id: o.id,
      amount: o.totalAmount,
      status: "SUCCESS",
    });
    expect(late.status).toBe(200);
    expect(late.body.outcome).toBe("REFUND_LATE");

    await expireDueOrders();
    expect(await ticketCount(o.id)).toBe(0);

    // ...and after the sweeper has run
    const again = await api("POST", `/orders/${o.id}/pay`, { token: buyer.token });
    expect(again.body.error.code).toBe("ORDER_EXPIRED");
  });

  test("cancelling after the hold lapsed → 409 ORDER_EXPIRED", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id)).body.order;
    await backdate(o.id);
    const res = await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ORDER_EXPIRED");
  });

  test("a seat held by a lapsed-but-not-yet-swept order is reclaimed on demand", async () => {
    const event = await createEvent({ regular: 1, vip: 0 });
    const first = await createBuyer();
    const second = await createBuyer();
    const o = (await order(first.token, event.id)).body.order;
    await backdate(o.id); // sweeper not running: the seat still looks taken

    const res = await order(second.token, event.id);
    expect(res.status).toBe(201);
    const old = (await api("GET", `/orders/${o.id}`, { token: first.token })).body.order;
    expect(old.status).toBe("EXPIRED");
    expect(await availability(event.id)).toEqual({ REGULAR: 0 });
  });

  test("expired orders no longer count toward the 4-ticket limit", async () => {
    const event = await createEvent();
    const buyer = await createBuyer();
    const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 4 }])).body.order;
    expect((await order(buyer.token, event.id)).status).toBe(409);

    await backdate(o.id);
    expect((await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 4 }])).status).toBe(
      201,
    );
  });
});
