import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  createBuyer,
  createEvent,
  invariantViolations,
  newEventId,
  order,
  resetDb,
  sqlClient,
  ticketCount,
  webhook,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

async function pendingOrder(quantity = 2) {
  const event = await createEvent();
  const buyer = await createBuyer();
  const o = (await order(buyer.token, event.id, [{ kind: "REGULAR", quantity }])).body.order;
  const notification = {
    event_id: newEventId(),
    order_id: o.id as string,
    amount: o.totalAmount as number,
    status: "SUCCESS",
    provider_ref: "sim_1",
  };
  return { buyer, order: o, notification };
}

const statusOf = async (token: string, orderId: string) =>
  (await api("GET", `/orders/${orderId}`, { token })).body.order.status;

const appliedPayments = async (orderId: string) =>
  (
    await sqlClient`SELECT count(*)::int AS n FROM payments WHERE order_id = ${orderId} AND outcome = 'APPLIED'`
  )[0]?.n;

describe("payment webhook", () => {
  test("a valid notification marks the order PAID and issues tickets", async () => {
    const { buyer, order: o, notification } = await pendingOrder(3);
    const res = await webhook(notification);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, outcome: "APPLIED", duplicate: false });
    expect(await statusOf(buyer.token, o.id)).toBe("PAID");
    expect(await ticketCount(o.id)).toBe(3);
  });

  test("the same notification delivered twice is applied once", async () => {
    const { order: o, notification } = await pendingOrder();
    const first = await webhook(notification);
    const second = await webhook(notification);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      outcome: "APPLIED",
      duplicate: true,
      paymentId: first.body.paymentId,
    });
    expect(await ticketCount(o.id)).toBe(2);
  });

  test("10 concurrent deliveries of the same notification: one processed, nine duplicates", async () => {
    const { order: o, notification } = await pendingOrder();
    const results = await Promise.all(Array.from({ length: 10 }, () => webhook(notification)));
    expect(results.every((r) => r.status === 200 && r.body.outcome === "APPLIED")).toBe(true);
    expect(results.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(await ticketCount(o.id)).toBe(2);
    expect(await appliedPayments(o.id)).toBe(1);
  });

  test("a second, different payment for a PAID order → REFUND_DUPLICATE, no new tickets", async () => {
    const { order: o, notification } = await pendingOrder();
    await webhook(notification);
    const res = await webhook({ ...notification, event_id: newEventId() });
    expect(res.body).toMatchObject({ outcome: "REFUND_DUPLICATE", duplicate: false });
    expect(await ticketCount(o.id)).toBe(2);
  });

  test("manual pay racing a webhook: exactly one payment is applied", async () => {
    for (let i = 0; i < 5; i++) {
      const { buyer, order: o, notification } = await pendingOrder();
      const [manual, hook] = await Promise.all([
        api("POST", `/orders/${o.id}/pay`, { token: buyer.token }),
        webhook(notification),
      ]);
      expect(manual.status).toBe(200);
      expect(["APPLIED", "REFUND_DUPLICATE"]).toContain(hook.body.outcome);
      expect(await appliedPayments(o.id)).toBe(1);
      expect(await ticketCount(o.id)).toBe(2);
    }
  });

  test("a notification arriving after expiry → REFUND_LATE, order not paid", async () => {
    const { buyer, order: o, notification } = await pendingOrder();
    await sqlClient`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = ${o.id}`;
    const res = await webhook(notification);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("REFUND_LATE");
    expect(await statusOf(buyer.token, o.id)).toBe("PENDING"); // the sweeper will expire it
    expect(await ticketCount(o.id)).toBe(0);
  });

  test("a notification for a CANCELLED order → REFUND_LATE", async () => {
    const { buyer, order: o, notification } = await pendingOrder();
    await api("POST", `/orders/${o.id}/cancel`, { token: buyer.token });
    const res = await webhook(notification);
    expect(res.body.outcome).toBe("REFUND_LATE");
    expect(await statusOf(buyer.token, o.id)).toBe("CANCELLED");
  });

  test("a FAILED charge leaves the order payable", async () => {
    const { buyer, order: o, notification } = await pendingOrder();
    const failed = await webhook({ ...notification, status: "FAILED" });
    expect(failed.body.outcome).toBe("FAILED");
    expect(await statusOf(buyer.token, o.id)).toBe("PENDING");

    const retry = await webhook({ ...notification, event_id: newEventId() });
    expect(retry.body.outcome).toBe("APPLIED");
  });

  test("a wrong amount → AMOUNT_MISMATCH, order untouched", async () => {
    const { buyer, order: o, notification } = await pendingOrder();
    const res = await webhook({ ...notification, amount: notification.amount - 1 });
    expect(res.body.outcome).toBe("AMOUNT_MISMATCH");
    expect(await statusOf(buyer.token, o.id)).toBe("PENDING");
    expect(await ticketCount(o.id)).toBe(0);
  });

  describe("signature", () => {
    test("wrong secret → 401", async () => {
      const { notification } = await pendingOrder();
      expect((await webhook(notification, { secret: "not-the-secret" })).status).toBe(401);
    });

    test("missing signature headers → 401", async () => {
      const { notification } = await pendingOrder();
      expect((await webhook(notification, { unsigned: true })).status).toBe(401);
    });

    test("body changed after signing → 401", async () => {
      const { order: o, notification } = await pendingOrder();
      const res = await webhook(notification, {
        tamper: (raw) => raw.replace(`"amount":${notification.amount}`, '"amount":1'),
      });
      expect(res.status).toBe(401);
      expect(await ticketCount(o.id)).toBe(0);
    });

    test("timestamp outside the 5-minute window (replay) → 401", async () => {
      const { notification } = await pendingOrder();
      const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
      expect((await webhook(notification, { timestamp: tenMinutesAgo })).status).toBe(401);
    });
  });

  test("signed but malformed payload → 400; unknown order → 404", async () => {
    const { notification } = await pendingOrder();
    expect((await webhook({ ...notification, order_id: "nope" })).status).toBe(400);
    expect((await webhook({ ...notification, amount: "lots" })).status).toBe(400);
    const unknown = await webhook({
      ...notification,
      order_id: "01a1f90e-0000-7000-8000-000000000000",
    });
    expect(unknown.status).toBe(404);
  });
});
