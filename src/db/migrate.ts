import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "./client";

await migrate(db, { migrationsFolder: "./drizzle" });
console.log("[migrate] database is up to date");
await sqlClient.end();
