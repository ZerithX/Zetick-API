import { Hono } from "hono";
import { requireAuth, requireRole } from "../../middleware/auth";
import type { AppEnv } from "../../types";
import { listTickets } from "./service";

/** Mounted under /tickets. */
export const ticketRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireRole("BUYER"))
  .get("/", async (c) => c.json({ tickets: await listTickets(c.var.user.id) }));
