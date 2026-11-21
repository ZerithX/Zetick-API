import { asc, inArray, sql } from "drizzle-orm";
import type { Executor } from "../../db/client";
import { orderItems, ticketTypes } from "../../db/schema";

/**
 * Return the seats held by `orderIds` to their ticket types.
 *
 * Must run inside the same transaction that moved those orders out of PENDING, so the
 * status change and the quota change commit (or roll back) together.
 *
 * Updates are issued one ticket type at a time in ascending id order. Order creation
 * locks ticket_types rows in the same order, so the two paths can never deadlock.
 */
export async function releaseQuota(tx: Executor, orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;

  const released = await tx
    .select({
      ticketTypeId: orderItems.ticketTypeId,
      quantity: sql<number>`sum(${orderItems.quantity})::int`,
    })
    .from(orderItems)
    .where(inArray(orderItems.orderId, orderIds))
    .groupBy(orderItems.ticketTypeId)
    .orderBy(asc(orderItems.ticketTypeId));

  for (const { ticketTypeId, quantity } of released) {
    await tx
      .update(ticketTypes)
      .set({ available: sql`${ticketTypes.available} + ${quantity}` })
      .where(sql`${ticketTypes.id} = ${ticketTypeId}`);
  }
}
