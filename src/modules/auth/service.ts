import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { users } from "../../db/schema";
import { AppError } from "../../lib/errors";
import type { Role } from "../../types";
import type { LoginInput, RegisterInput } from "./schemas";
import { issueToken } from "./token";

const publicColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  createdAt: users.createdAt,
};

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

/** Computed once so unknown emails cost the same verify time as wrong passwords. */
let dummyHash: Promise<string> | undefined;

export async function register(input: RegisterInput, role: Role = "BUYER") {
  const passwordHash = await hashPassword(input.password);
  // ON CONFLICT instead of "check then insert": two concurrent sign-ups can't both win.
  const [user] = await db
    .insert(users)
    .values({ email: input.email, name: input.name, passwordHash, role })
    .onConflictDoNothing({ target: users.email })
    .returning(publicColumns);
  if (!user) throw new AppError("EMAIL_TAKEN", "Email is already registered");
  return { user, ...(await issueToken(user)) };
}

export async function login(input: LoginInput) {
  const [row] = await db.select().from(users).where(eq(users.email, input.email));
  dummyHash ??= hashPassword("timing-equaliser");
  const ok = await Bun.password.verify(input.password, row?.passwordHash ?? (await dummyHash));
  if (!row || !ok) throw new AppError("UNAUTHORIZED", "Invalid email or password");
  const { passwordHash: _omit, ...user } = row;
  return { user, ...(await issueToken(user)) };
}

export async function getUser(id: string) {
  const [user] = await db.select(publicColumns).from(users).where(eq(users.id, id));
  if (!user) throw new AppError("UNAUTHORIZED", "User no longer exists");
  return user;
}
