import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orders } from "../../db/schema";
import { releaseQuota } from "./quota";

const BATCH_SIZE = 500;

/**
 * Expire PENDING orders whose hold has run out, and give their seats back.
 *
 * - The time check is `expires_at <= now()` on the DB clock, the same clock used to set
 *   `expires_at` and by pay/cancel (`expires_at > now()`), so an order can never be both
 *   payable and expirable at the same instant.
 * - `FOR UPDATE SKIP LOCKED` lets several sweepers (or the on-demand call from order
 *   creation) run concurrently without blocking on, or double-processing, the same row.
 *   A row being paid or cancelled right now is locked, so it is skipped and the other
 *   transaction decides its fate.
 *
 * @returns number of orders expired.
 */
export async function expireDueOrders(options: { eventId?: string } = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const expired = await db.transaction(async (tx) => {
      const due = tx
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.status, "PENDING"),
            lte(orders.expiresAt, sql`now()`),
            options.eventId ? eq(orders.eventId, options.eventId) : undefined,
          ),
        )
        .orderBy(asc(orders.expiresAt))
        .limit(BATCH_SIZE)
        .for("update", { skipLocked: true });

      const rows = await tx
        .update(orders)
        .set({ status: "EXPIRED", expiredAt: sql`now()` })
        .where(and(inArray(orders.id, due), eq(orders.status, "PENDING")))
        .returning({ id: orders.id });

      await releaseQuota(
        tx,
        rows.map((r) => r.id),
      );
      return rows.length;
    });
    total += expired;
    if (expired < BATCH_SIZE) return total;
  }
}
