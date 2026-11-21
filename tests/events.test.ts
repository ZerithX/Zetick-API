import { beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  availability,
  createBuyer,
  createEvent,
  createOrganizer,
  order,
  resetDb,
} from "./helpers";

beforeEach(resetDb);

const validEvent = {
  name: "Jazz Night",
  venue: "TIM",
  startsAt: "2030-12-20T19:00:00+07:00",
  ticketTypes: [
    { kind: "VIP", price: 750_000, quota: 20 },
    { kind: "REGULAR", price: 250_000, quota: 80 },
  ],
};

describe("events", () => {
  test("organizer creates an event with REGULAR and VIP, each with its own quota and price", async () => {
    const organizer = await createOrganizer();
    const res = await api("POST", "/events", { token: organizer.token, body: validEvent });
    expect(res.status).toBe(201);
    expect(res.body.event.totalQuota).toBe(100);
    expect(res.body.event.ticketTypes).toMatchObject([
      { kind: "REGULAR", price: 250_000, quota: 80, available: 80, soldOut: false },
      { kind: "VIP", price: 750_000, quota: 20, available: 20, soldOut: false },
    ]);
  });

  test("buyers cannot create events; anonymous users get 401", async () => {
    const buyer = await createBuyer();
    expect((await api("POST", "/events", { token: buyer.token, body: validEvent })).status).toBe(
      403,
    );
    expect((await api("POST", "/events", { body: validEvent })).status).toBe(401);
  });

  test.each([
    ["duplicate kind", { ticketTypes: [validEvent.ticketTypes[0], validEvent.ticketTypes[0]] }],
    ["zero quota", { ticketTypes: [{ kind: "VIP", price: 1, quota: 0 }] }],
    ["negative price", { ticketTypes: [{ kind: "VIP", price: -1, quota: 1 }] }],
    ["start in the past", { startsAt: "2020-01-01T00:00:00Z" }],
  ])("rejects %s with 400", async (_label, patch) => {
    const organizer = await createOrganizer();
    const res = await api("POST", "/events", {
      token: organizer.token,
      body: { ...validEvent, ...patch },
    });
    expect(res.status).toBe(400);
  });

  test("anyone can list events and see remaining quota per type", async () => {
    const event = await createEvent({ regular: 5, vip: 2 });
    const buyer = await createBuyer();
    await order(buyer.token, event.id, [{ kind: "REGULAR", quantity: 3 }]);

    const list = await api("GET", "/events");
    expect(list.status).toBe(200);
    expect(list.body.events).toHaveLength(1);
    expect(await availability(event.id)).toEqual({ REGULAR: 2, VIP: 2 });
  });

  test("unknown or malformed event id → 404", async () => {
    expect((await api("GET", "/events/01a1f90e-0000-7000-8000-000000000000")).status).toBe(404);
    expect((await api("GET", "/events/not-a-uuid")).status).toBe(404);
  });
});
