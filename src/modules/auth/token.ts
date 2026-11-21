import { sign, verify } from "hono/jwt";
import { config } from "../../config";
import type { AuthUser, Role } from "../../types";

const ALG = "HS256";

export async function issueToken(user: AuthUser): Promise<{ token: string; expiresAt: string }> {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + config.JWT_EXPIRES_IN_SECONDS;
  const token = await sign(
    { sub: user.id, role: user.role, iat: now, exp },
    config.JWT_SECRET,
    ALG,
  );
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

/** Throws if the token is malformed, expired, or signed with another key/algorithm. */
export async function verifyToken(token: string): Promise<AuthUser> {
  const payload = await verify(token, config.JWT_SECRET, ALG);
  return { id: String(payload.sub), role: payload.role as Role };
}
