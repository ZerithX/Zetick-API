import { Hono } from "hono";
import { parseJson } from "../../lib/validate";
import { requireAuth } from "../../middleware/auth";
import type { AppEnv } from "../../types";
import { loginSchema, registerSchema } from "./schemas";
import * as auth from "./service";

export const authRoutes = new Hono<AppEnv>()
  .post("/register", async (c) => {
    const input = await parseJson(c, registerSchema);
    return c.json(await auth.register(input), 201);
  })
  .post("/login", async (c) => {
    const input = await parseJson(c, loginSchema);
    return c.json(await auth.login(input));
  })
  .get("/me", requireAuth, async (c) => {
    return c.json({ user: await auth.getUser(c.var.user.id) });
  });
