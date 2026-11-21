import type { userRole } from "./db/schema";

export type Role = (typeof userRole.enumValues)[number];

export interface AuthUser {
  id: string;
  role: Role;
}

export interface AppEnv {
  Variables: {
    user: AuthUser;
  };
}
