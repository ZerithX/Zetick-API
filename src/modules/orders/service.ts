import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { config } from "../../config";
import { db } from "../../db/client";
import { events, orderItems, orders, ticketTypes } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { ticketsForOrders } from "../tickets/service";
import { expireDueOrders } from "./expiry";
import { releaseQuota } from "./quota";
import { type CreateOrderInput, MAX_TICKETS_PER_BUYER_PER_EVENT } from "./schemas";

type OrderRow = typeof orders.$inferSelect;

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Place an order that holds quota for ORDER_HOLD_MINUTES.
 *
 * A ticket type can look sold out only because of holds that have already lapsed but
 * haven't been swept yet. In that case we expire this event's overdue orders on the spot
 * and retry once, so a buyer is never turned away by sweeper lag.
 */
export async function createOrder(userId: string, eventId: string, input: CreateOrderInput) {
  try {
    return await placeOrder(userId, eventId, input);
  } catch (err) {
    if (err instanceof AppError && err.code === "SOLD_OUT") {
      const released = await expireDueOrders({ eventId });
      if (released > 0) return placeOrder(userId, eventId, input);
    }
    throw err;
  }
}

async function placeOrder(userId: string, eventId: string, input: CreateOrderInput) {
  const [event] = await db
    .select({ id: events.id, startsAt: events.startsAt })
    .from(events)
    .where(eq(events.id, eventId));
  if (!event) throw new AppError("NOT_FOUND", "Event not found");
  if (event.startsAt.getTime() <= Date.now()) {
    throw new AppError("SALES_CLOSED", "Event has already started");
  }

  const types = await db
    .select({ id: ticketTypes.id, kind: ticketTypes.kind })
    .from(ticketTypes)
    .where(eq(ticketTypes.eventId, eventId));

  // Resolve kinds to ticket type ids, then sort by id: every transaction that touches
  // several ticket_types rows locks them in this same order, so they can't deadlock.
  const lines = input.items
    .map((item) => {
      const type = types.find((t) => t.kind === item.kind);
      if (!type) {
        throw new AppError("VALIDATION_ERROR", `This event has no ${item.kind} tickets`);
      }
      return { ticketTypeId: type.id, kind: item.kind, quantity: item.quantity };
    })
    .sort((a, b) => (a.ticketTypeId < b.ticketTypeId ? -1 : 1));
  const requested = lines.reduce((n, l) => n + l.quantity, 0);

  const orderId = await db.transaction(async (tx) => {
    // 1. Serialise this buyer's orders for this event. Different buyers never wait on each
    //    other here; only concurrent requests from the same buyer for the same event do.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}::text || ':' || ${eventId}::text, 0))`,
    );

    // 2. Per-buyer limit: PAID orders plus PENDING orders whose hold is still live.
    //    Read *after* taking the lock, so a concurrent order by the same buyer is visible.
    const [usage] = await tx
      .select({ held: sql<number>`coalesce(sum(${orders.ticketCount}), 0)::int` })
      .from(orders)
      .where(
        and(
          eq(orders.userId, userId),
          eq(orders.eventId, eventId),
          sql`(${orders.status} = 'PAID' OR (${orders.status} = 'PENDING' AND ${orders.expiresAt} > now()))`,
        ),
      );
    const held = usage?.held ?? 0;
    if (held + requested > MAX_TICKETS_PER_BUYER_PER_EVENT) {
      throw new AppError(
        "TICKET_LIMIT_EXCEEDED",
        `Max ${MAX_TICKETS_PER_BUYER_PER_EVENT} tickets per buyer per event; you already hold ${held}`,
        { max: MAX_TICKETS_PER_BUYER_PER_EVENT, held, requested },
      );
    }

    // 3. Reserve seats with a conditional, atomic decrement. The row lock taken by UPDATE
    //    serialises concurrent buyers, and `available >= q` is re-checked against the latest
    //    row version, so quota never goes negative (the CHECK constraint backs this up).
    const priced: { ticketTypeId: string; quantity: number; unitPrice: number }[] = [];
    for (const line of lines) {
      const [row] = await tx
        .update(ticketTypes)
        .set({ available: sql`${ticketTypes.available} - ${line.quantity}` })
        .where(
          and(
            eq(ticketTypes.id, line.ticketTypeId),
            sql`${ticketTypes.available} >= ${line.quantity}`,
          ),
        )
        .returning({ price: ticketTypes.price });
      if (!row) {
        // Throwing rolls back any decrement already made for the other ticket type.
        throw new AppError("SOLD_OUT", `Not enough ${line.kind} tickets left`, { kind: line.kind });
      }
      priced.push({
        ticketTypeId: line.ticketTypeId,
        quantity: line.quantity,
        unitPrice: row.price,
      });
    }

    // 4. Record the order. expires_at comes from the DB clock, like every later check.
    const [order] = await tx
      .insert(orders)
      .values({
        userId,
        eventId,
        ticketCount: requested,
        totalAmount: priced.reduce((n, p) => n + p.quantity * p.unitPrice, 0),
        expiresAt: sql`now() + make_interval(mins => ${config.ORDER_HOLD_MINUTES})`,
      })
      .returning({ id: orders.id });
    if (!order) throw new Error("order insert returned no row");

    await tx.insert(orderItems).values(priced.map((p) => ({ ...p, orderId: order.id })));
    return order.id;
  });

  return getOrder(userId, orderId);
}

// ---------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------

export async function cancelOrder(userId: string, orderId: string) {
  await db.transaction(async (tx) => {
    // Conditional transition: only a live PENDING order owned by the caller can be cancelled.
    // If pay, expire, or another cancel got there first, this matches 0 rows.
    const [cancelled] = await tx
      .update(orders)
      .set({ status: "CANCELLED", cancelledAt: sql`now()` })
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.userId, userId),
          eq(orders.status, "PENDING"),
          sql`${orders.expiresAt} > now()`,
        ),
      )
      .returning({ id: orders.id });

    if (!cancelled) {
      const [current] = await tx
        .select({ status: orders.status })
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
      if (!current) throw new AppError("NOT_FOUND", "Order not found");
      if (current.status === "PENDING" || current.status === "EXPIRED") {
        throw new AppError("ORDER_EXPIRED", "Order has expired; its tickets were released");
      }
      throw new AppError("ORDER_NOT_PENDING", `Order is already ${current.status}`, {
        status: current.status,
      });
    }

    await releaseQuota(tx, [cancelled.id]);
  });

  return getOrder(userId, orderId);
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

async function present(rows: (OrderRow & { eventName: string })[]) {
  if (rows.length === 0) return [];
  const items = await db
    .select({
      orderId: orderItems.orderId,
      ticketTypeId: orderItems.ticketTypeId,
      kind: ticketTypes.kind,
      quantity: orderItems.quantity,
      unitPrice: orderItems.unitPrice,
    })
    .from(orderItems)
    .innerJoin(ticketTypes, eq(ticketTypes.id, orderItems.ticketTypeId))
    .where(
      inArray(
        orderItems.orderId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(ticketTypes.kind));
  const issued = await ticketsForOrders(rows.filter((r) => r.status === "PAID").map((r) => r.id));

  return rows.map(({ userId: _owner, ...order }) => ({
    ...order,
    items: items
      .filter((i) => i.orderId === order.id)
      .map(({ orderId: _order, ...i }) => ({ ...i, subtotal: i.quantity * i.unitPrice })),
    tickets: issued.filter((t) => t.orderId === order.id).map(({ orderId: _order, ...t }) => t),
  }));
}

const orderWithEvent = () =>
  db
    .select({ order: orders, eventName: events.name })
    .from(orders)
    .innerJoin(events, eq(events.id, orders.eventId));

export async function listOrders(userId: string) {
  const rows = await orderWithEvent()
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.createdAt));
  return present(rows.map((r) => ({ ...r.order, eventName: r.eventName })));
}

/** Another buyer's order is reported as 404, not 403, so order ids can't be probed. */
export async function getOrder(userId: string, orderId: string) {
  const [row] = await orderWithEvent().where(
    and(eq(orders.id, orderId), eq(orders.userId, userId)),
  );
  if (!row) throw new AppError("NOT_FOUND", "Order not found");
  const [order] = await present([{ ...row.order, eventName: row.eventName }]);
  if (!order) throw new AppError("NOT_FOUND", "Order not found");
  return order;
}
