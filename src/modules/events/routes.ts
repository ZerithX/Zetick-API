import { Hono } from "hono";
import { parseId, parseJson } from "../../lib/validate";
import { requireAuth, requireRole } from "../../middleware/auth";
import type { AppEnv } from "../../types";
import { createEventSchema } from "./schemas";
import * as eventsService from "./service";

export const eventRoutes = new Hono<AppEnv>()
  .post("/", requireAuth, requireRole("ORGANIZER"), async (c) => {
    const input = await parseJson(c, createEventSchema);
    return c.json({ event: await eventsService.createEvent(c.var.user.id, input) }, 201);
  })
  .get("/", async (c) => {
    return c.json({ events: await eventsService.listEvents() });
  })
  .get("/:id", async (c) => {
    const id = parseId(c.req.param("id"), "Event");
    return c.json({ event: await eventsService.getEvent(id) });
  });
