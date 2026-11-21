import { and, asc, eq, sql } from "drizzle-orm";
import type { Executor } from "../../db/client";
import { db } from "../../db/client";
import {
  orderItems,
  orders,
  type paymentOutcome,
  payments,
  tickets,
  ticketTypes,
} from "../../db/schema";
import { AppError } from "../../lib/errors";
import { generateTicketCode } from "../../lib/ticket-code";
import { getOrder } from "../orders/service";

export type PaymentOutcome = (typeof paymentOutcome.enumValues)[number];

export interface PaymentInput {
  orderId: string;
  /** Unique per provider notification; a redelivery reuses it. */
  idempotencyKey: string;
  amount: number;
  status: "SUCCESS" | "FAILED";
  providerRef?: string;
  payload?: unknown;
}

export interface PaymentResult {
  paymentId: string;
  outcome: PaymentOutcome;
  /** True when this idempotency key was already processed; nothing changed this time. */
  duplicate: boolean;
}

/**
 * The single path that turns a payment notification into a paid order + tickets.
 * Used by the webhook, the manual "pay" endpoint and scripts/pay.ts.
 *
 * Outcomes:
 * - APPLIED           order went PENDING -> PAID and tickets were issued (exactly once)
 * - FAILED            provider reported a failed charge; order stays PENDING
 * - AMOUNT_MISMATCH   captured amount != order total; order untouched, money to refund
 * - REFUND_LATE       money arrived after the order expired / was cancelled
 * - REFUND_DUPLICATE  a second, different payment for an order that is already PAID
 *
 * Safety layers against issuing tickets twice:
 * 1. `payments.idempotency_key` UNIQUE + ON CONFLICT DO NOTHING: a redelivered
 *    notification is recognised and returns the stored outcome. A concurrent redelivery
 *    blocks on the unique index until the first transaction commits.
 * 2. PENDING -> PAID is a conditional UPDATE; only one transaction can ever match.
 * 3. Partial unique index: at most one APPLIED payment per order.
 * 4. UNIQUE(order_id, seq) on tickets.
 */
export async function applyPayment(input: PaymentInput): Promise<PaymentResult> {
  const [order] = await db
    .select({ id: orders.id, totalAmount: orders.totalAmount })
    .from(orders)
    .where(eq(orders.id, input.orderId));
  if (!order) throw new AppError("NOT_FOUND", "Order not found");

  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(payments)
      .values({
        orderId: input.orderId,
        idempotencyKey: input.idempotencyKey,
        providerRef: input.providerRef,
        amount: input.amount,
        status: input.status,
        payload: input.payload ?? {},
      })
      .onConflictDoNothing({ target: payments.idempotencyKey })
      .returning({ id: payments.id });

    if (!inserted) {
      const [seen] = await tx
        .select({ id: payments.id, outcome: payments.outcome })
        .from(payments)
        .where(eq(payments.idempotencyKey, input.idempotencyKey));
      if (!seen?.outcome) throw new Error("idempotency key exists without an outcome");
      return { paymentId: seen.id, outcome: seen.outcome, duplicate: true };
    }

    const outcome = await decideOutcome(tx, input, order.totalAmount);
    await tx.update(payments).set({ outcome }).where(eq(payments.id, inserted.id));
    return { paymentId: inserted.id, outcome, duplicate: false };
  });
}

async function decideOutcome(
  tx: Executor,
  input: PaymentInput,
  totalAmount: number,
): Promise<PaymentOutcome> {
  if (input.status === "FAILED") return "FAILED";
  if (input.amount !== totalAmount) return "AMOUNT_MISMATCH";

  // Same predicate as cancel; the sweeper uses the complement (expires_at <= now()).
  const [paid] = await tx
    .update(orders)
    .set({ status: "PAID", paidAt: sql`now()` })
    .where(
      and(
        eq(orders.id, input.orderId),
        eq(orders.status, "PENDING"),
        sql`${orders.expiresAt} > now()`,
      ),
    )
    .returning({ id: orders.id });

  if (paid) {
    await issueTickets(tx, paid.id);
    return "APPLIED";
  }

  const [current] = await tx
    .select({ status: orders.status })
    .from(orders)
    .where(eq(orders.id, input.orderId));
  return current?.status === "PAID" ? "REFUND_DUPLICATE" : "REFUND_LATE";
}

/** One ticket per seat, numbered 1..N within the order (REGULAR first, then VIP). */
async function issueTickets(tx: Executor, orderId: string): Promise<void> {
  const items = await tx
    .select({ ticketTypeId: orderItems.ticketTypeId, quantity: orderItems.quantity })
    .from(orderItems)
    .innerJoin(ticketTypes, eq(ticketTypes.id, orderItems.ticketTypeId))
    .where(eq(orderItems.orderId, orderId))
    .orderBy(asc(ticketTypes.kind));

  let seq = 0;
  const rows = items.flatMap((item) =>
    Array.from({ length: item.quantity }, () => ({
      orderId,
      ticketTypeId: item.ticketTypeId,
      seq: ++seq,
      code: generateTicketCode(),
    })),
  );
  await tx.insert(tickets).values(rows);
}

/**
 * Simulated checkout: "the buyer pays the exact total right now".
 * Goes through applyPayment like a real provider notification, with a deterministic
 * idempotency key, so calling it twice is safe and returns the same tickets.
 */
export async function payOrder(userId: string, orderId: string) {
  const order = await getOrder(userId, orderId); // 404 unless the caller owns it
  if (order.status === "PAID") return order;
  if (order.status === "CANCELLED") {
    throw new AppError("ORDER_NOT_PENDING", "Order was cancelled", { status: order.status });
  }
  if (order.status === "EXPIRED") {
    throw new AppError("ORDER_EXPIRED", "Order has expired; its tickets were released");
  }

  const result = await applyPayment({
    orderId,
    idempotencyKey: `manual:${orderId}`,
    amount: order.totalAmount,
    status: "SUCCESS",
    providerRef: "manual",
    payload: { source: "POST /orders/:id/pay" },
  });

  const fresh = await getOrder(userId, orderId);
  if (fresh.status === "PAID") return fresh; // APPLIED, or a webhook won the race
  if (fresh.status === "CANCELLED") {
    throw new AppError("ORDER_NOT_PENDING", "Order was cancelled; refund issued", {
      status: fresh.status,
    });
  }
  if (result.outcome === "REFUND_LATE") {
    throw new AppError("ORDER_EXPIRED", "Order expired before payment completed; refund issued");
  }
  throw new AppError("ORDER_NOT_PENDING", `Payment not applied: ${result.outcome}`, result);
}
