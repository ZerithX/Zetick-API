import { asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db/client";
import { events, ticketTypes } from "../../db/schema";
import { AppError } from "../../lib/errors";
import type { CreateEventInput } from "./schemas";

type EventRow = typeof events.$inferSelect;
type TicketTypeRow = typeof ticketTypes.$inferSelect;

const KIND_ORDER = { REGULAR: 0, VIP: 1 } as const;

function present(event: EventRow, types: TicketTypeRow[]) {
  const ticketTypesOut = types
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    .map(({ id, kind, price, quota, available }) => ({
      id,
      kind,
      price,
      quota,
      available,
      soldOut: available === 0,
    }));
  return {
    ...event,
    totalQuota: ticketTypesOut.reduce((n, t) => n + t.quota, 0),
    totalAvailable: ticketTypesOut.reduce((n, t) => n + t.available, 0),
    ticketTypes: ticketTypesOut,
  };
}

export async function createEvent(organizerId: string, input: CreateEventInput) {
  return db.transaction(async (tx) => {
    const [event] = await tx
      .insert(events)
      .values({
        organizerId,
        name: input.name,
        description: input.description,
        venue: input.venue,
        startsAt: input.startsAt,
      })
      .returning();
    if (!event) throw new Error("event insert returned no row");

    const types = await tx
      .insert(ticketTypes)
      .values(input.ticketTypes.map((t) => ({ ...t, eventId: event.id, available: t.quota })))
      .returning();
    return present(event, types);
  });
}

export async function listEvents() {
  const rows = await db.select().from(events).orderBy(asc(events.startsAt), desc(events.createdAt));
  if (rows.length === 0) return [];
  const types = await db
    .select()
    .from(ticketTypes)
    .where(
      inArray(
        ticketTypes.eventId,
        rows.map((e) => e.id),
      ),
    );
  return rows.map((e) =>
    present(
      e,
      types.filter((t) => t.eventId === e.id),
    ),
  );
}

export async function getEvent(id: string) {
  const [event] = await db.select().from(events).where(eq(events.id, id));
  if (!event) throw new AppError("NOT_FOUND", "Event not found");
  const types = await db.select().from(ticketTypes).where(eq(ticketTypes.eventId, id));
  return present(event, types);
}
