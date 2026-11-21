import { createMiddleware } from "hono/factory";
import { AppError } from "../lib/errors";
import { verifyToken } from "../modules/auth/token";
import type { AppEnv, Role } from "../types";

// Auth Bearer
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("Authorization");
  const match = header?.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) throw new AppError("UNAUTHORIZED", "Missing bearer token");
  try {
    c.set("user", await verifyToken(match[1]));
  } catch {
    throw new AppError("UNAUTHORIZED", "Invalid or expired token");
  }
  await next();
});

export const requireRole = (...roles: Role[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!roles.includes(c.var.user.role)) {
      throw new AppError("FORBIDDEN", `Requires role: ${roles.join(" or ")}`);
    }
    await next();
  });
