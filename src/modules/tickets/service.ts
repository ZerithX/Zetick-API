import { asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db/client";
import { events, orders, tickets, ticketTypes } from "../../db/schema";

const ticketColumns = {
  id: tickets.id,
  code: tickets.code,
  seq: tickets.seq,
  kind: ticketTypes.kind,
  orderId: tickets.orderId,
  issuedAt: tickets.issuedAt,
};

/** All tickets the buyer owns, newest event purchase first. */
export async function listTickets(userId: string) {
  return db
    .select({
      ...ticketColumns,
      event: {
        id: events.id,
        name: events.name,
        venue: events.venue,
        startsAt: events.startsAt,
      },
    })
    .from(tickets)
    .innerJoin(orders, eq(orders.id, tickets.orderId))
    .innerJoin(events, eq(events.id, orders.eventId))
    .innerJoin(ticketTypes, eq(ticketTypes.id, tickets.ticketTypeId))
    .where(eq(orders.userId, userId))
    .orderBy(desc(tickets.issuedAt), asc(tickets.seq));
}

/** Tickets for a set of orders (caller is responsible for ownership). */
export async function ticketsForOrders(orderIds: string[]) {
  if (orderIds.length === 0) return [];
  return db
    .select(ticketColumns)
    .from(tickets)
    .innerJoin(ticketTypes, eq(ticketTypes.id, tickets.ticketTypeId))
    .where(inArray(tickets.orderId, orderIds))
    .orderBy(asc(tickets.seq));
}
