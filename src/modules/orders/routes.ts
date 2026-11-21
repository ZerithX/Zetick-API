import { Hono } from "hono";
import { parseId, parseJson } from "../../lib/validate";
import { requireAuth, requireRole } from "../../middleware/auth";
import type { AppEnv } from "../../types";
import { payOrder } from "../payments/service";
import { createOrderSchema } from "./schemas";
import * as ordersService from "./service";

/** Mounted under /events: POST /events/:id/orders */
export const eventOrderRoutes = new Hono<AppEnv>().post(
  "/:id/orders",
  requireAuth,
  requireRole("BUYER"),
  async (c) => {
    const eventId = parseId(c.req.param("id"), "Event");
    const input = await parseJson(c, createOrderSchema);
    return c.json({ order: await ordersService.createOrder(c.var.user.id, eventId, input) }, 201);
  },
);

/** Mounted under /orders. Every route acts on the caller's own orders only. */
export const orderRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireRole("BUYER"))
  .get("/", async (c) => {
    return c.json({ orders: await ordersService.listOrders(c.var.user.id) });
  })
  .get("/:id", async (c) => {
    const id = parseId(c.req.param("id"), "Order");
    return c.json({ order: await ordersService.getOrder(c.var.user.id, id) });
  })
  .post("/:id/cancel", async (c) => {
    const id = parseId(c.req.param("id"), "Order");
    return c.json({ order: await ordersService.cancelOrder(c.var.user.id, id) });
  })
  /** Simulated payment (see also POST /webhooks/payment and scripts/pay.ts). Idempotent. */
  .post("/:id/pay", async (c) => {
    const id = parseId(c.req.param("id"), "Order");
    return c.json({ order: await payOrder(c.var.user.id, id) });
  });
