import { createApp } from "./app";
import { config } from "./config";
import { sqlClient } from "./db/client";
import { startSweeper } from "./jobs/sweeper";

const app = createApp({ log: config.NODE_ENV !== "test" });

const server = Bun.serve({ port: config.PORT, fetch: app.fetch });
const stopSweeper = startSweeper();
console.log(`[api] listening on http://localhost:${server.port}`);

async function shutdown(signal: string) {
  console.log(`[api] ${signal} received, shutting down`);
  stopSweeper();
  await server.stop();
  await sqlClient.end({ timeout: 5 });
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
