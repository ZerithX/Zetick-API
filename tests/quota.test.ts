import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  availability,
  createBuyer,
  createEvent,
  createOrganizer,
  invariantViolations,
  order,
  resetDb,
  sqlClient,
} from "./helpers";

beforeEach(resetDb);
afterEach(async () => {
  expect(await invariantViolations()).toEqual({ quota: 0, tickets: 0, payments: 0 });
});

describe("quota", () => {
  test("ordering past the remaining quota → 409 SOLD_OUT, nothing changes", async () => {
    const event = await createEvent({ regular: 3, vip: 1 });
    const a = await createBuyer();
    const b = await createBuyer();

    expect((await order(a.token, event.id, [{ kind: "REGULAR", quantity: 2 }])).status).toBe(201);
    const tooMany = await order(b.token, event.id, [{ kind: "REGULAR", quantity: 2 }]);
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error).toMatchObject({ code: "SOLD_OUT", details: { kind: "REGULAR" } });
    expect(await availability(event.id)).toEqual({ REGULAR: 1, VIP: 1 });

    // The last seat is still sellable
    expect((await order(b.token, event.id, [{ kind: "REGULAR", quantity: 1 }])).status).toBe(201);
    expect(await availability(event.id)).toEqual({ REGULAR: 0, VIP: 1 });
  });

  test("a mixed order is all-or-nothing: if VIP is sold out, REGULAR is not taken", async () => {
    const event = await createEvent({ regular: 10, vip: 1 });
    const a = await createBuyer();
    const b = await createBuyer();
    await order(a.token, event.id, [{ kind: "VIP", quantity: 1 }]);

    const mixed = await order(b.token, event.id, [
      { kind: "REGULAR", quantity: 2 },
      { kind: "VIP", quantity: 1 },
    ]);
    expect(mixed.status).toBe(409);
    expect(await availability(event.id)).toEqual({ REGULAR: 10, VIP: 0 });
  });

  test("REGULAR and VIP quotas are independent", async () => {
    const event = await createEvent({ regular: 1, vip: 1 });
    const a = await createBuyer();
    const b = await createBuyer();
    await order(a.token, event.id, [{ kind: "REGULAR", quantity: 1 }]);
    expect((await order(b.token, event.id, [{ kind: "REGULAR", quantity: 1 }])).status).toBe(409);
    expect((await order(b.token, event.id, [{ kind: "VIP", quantity: 1 }])).status).toBe(201);
  });

  test("the database itself refuses negative availability (CHECK constraint)", async () => {
    const event = await createEvent({ regular: 1 });
    const regular = event.ticketTypes.find((t) => t.kind === "REGULAR");
    let error: unknown;
    try {
      await sqlClient`UPDATE ticket_types SET available = available - 2 WHERE id = ${regular?.id ?? ""}`;
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ code: "23514", constraint_name: "ticket_types_available_range" });
  });

  test("ordering after the event started → 409 SALES_CLOSED", async () => {
    const event = await createEvent();
    await sqlClient`UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = ${event.id}`;
    const buyer = await createBuyer();
    const res = await order(buyer.token, event.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SALES_CLOSED");
  });

  test("unknown event → 404; organizers cannot buy → 403", async () => {
    const buyer = await createBuyer();
    const missing = await order(buyer.token, "01a1f90e-0000-7000-8000-000000000000");
    expect(missing.status).toBe(404);

    const event = await createEvent();
    const organizer = await createOrganizer();
    expect((await order(organizer.token, event.id)).status).toBe(403);
    expect((await api("POST", `/events/${event.id}/orders`, { body: {} })).status).toBe(401);
  });
});
