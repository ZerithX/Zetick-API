import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config";
import * as schema from "./schema";

export const sqlClient = postgres(config.DATABASE_URL, {
  max: config.DB_POOL_MAX,
  onnotice: () => {},
});

export const db = drizzle(sqlClient, { schema, casing: "snake_case" });

export type Database = typeof db;
export type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];
