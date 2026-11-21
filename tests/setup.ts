/**
 * Test preload: point the app at a dedicated test database (never the dev one), create it
 * if missing, and run migrations. Runs before any test file imports app code, so env
 * changes here are what src/config.ts sees.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (copy .env.example to .env) or TEST_DATABASE_URL");
const testUrl = new URL(base);
if (!process.env.TEST_DATABASE_URL) testUrl.pathname = `${testUrl.pathname}_test`;
const testDbName = testUrl.pathname.slice(1);

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: testUrl.toString(),
  // Fixed, test-only values (never the real ones from .env).
  JWT_SECRET: "test-only-jwt-secret-0123456789abcdef",
  WEBHOOK_SECRET: "test-only-webhook-secret-0123456789ab",
  ORGANIZER_EMAIL: "organizer@test.local",
  ORGANIZER_PASSWORD: "test-only-organizer-password",
  ORDER_HOLD_MINUTES: "15",
});

const adminUrl = new URL(testUrl);
adminUrl.pathname = "/postgres";
const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
try {
  await admin.unsafe(`CREATE DATABASE "${testDbName}"`);
} catch (err) {
  if ((err as { code?: string }).code !== "42P04") throw err; // 42P04 = already exists
} finally {
  await admin.end();
}

const migrator = postgres(testUrl.toString(), { max: 1, onnotice: () => {} });
await migrate(drizzle(migrator), { migrationsFolder: "./drizzle" });
await migrator.end();
