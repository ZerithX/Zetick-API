import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { logger } from "hono/logger";
import { db } from "./db/client";
import { errorHandler, notFoundHandler } from "./middleware/error";
import { authRoutes } from "./modules/auth/routes";
import { eventRoutes } from "./modules/events/routes";
import { eventOrderRoutes, orderRoutes } from "./modules/orders/routes";
import { webhookRoutes } from "./modules/payments/routes";
import { ticketRoutes } from "./modules/tickets/routes";
import type { AppEnv } from "./types";

export function createApp(options: { log?: boolean } = {}) {
  const app = new Hono<AppEnv>();

  if (options.log) {
    const log = logger();
    app.use((c, next) => (c.req.path === "/health" ? next() : log(c, next)));
  }

  // Same cap as nginx, so the API is protected even when reached without the gateway.
  app.use(
    bodyLimit({
      maxSize: 64 * 1024,
      onError: (c) =>
        c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large" } }, 413),
    }),
  );

  app.get("/health", async (c) => {
    await db.execute(sql`select 1`);
    return c.json({ status: "ok" });
  });

  app.route("/auth", authRoutes);
  app.route("/events", eventRoutes);
  app.route("/events", eventOrderRoutes);
  app.route("/orders", orderRoutes);
  app.route("/tickets", ticketRoutes);
  app.route("/webhooks", webhookRoutes);

  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  return app;
}

export type App = ReturnType<typeof createApp>;
