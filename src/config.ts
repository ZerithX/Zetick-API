import { z } from "zod";

const secret = (name: string) =>
  z
    .string({ error: `${name} is required (see .env.example)` })
    .min(32, `${name} must be at least 32 characters (e.g. \`openssl rand -hex 32\`)`);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string({ error: "DATABASE_URL is required (see .env.example)" }).min(1),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  JWT_SECRET: secret("JWT_SECRET"),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(86_400),
  WEBHOOK_SECRET: secret("WEBHOOK_SECRET"),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  ORGANIZER_EMAIL: z.email({ error: "ORGANIZER_EMAIL is required (see .env.example)" }),
  ORGANIZER_PASSWORD: z
    .string({ error: "ORGANIZER_PASSWORD is required (see .env.example)" })
    .min(12, "ORGANIZER_PASSWORD must be at least 12 characters"),
  ORGANIZER_NAME: z.string().min(1).default("Event Organizer"),
  ORDER_HOLD_MINUTES: z.coerce.number().int().positive().default(15),
  SWEEPER_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
});

function loadConfig() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    console.error(`[config] invalid environment:\n${problems.join("\n")}`);
    process.exit(1);
  }
  const cfg = result.data;
  if (cfg.NODE_ENV === "production") {
    const placeholders = (["JWT_SECRET", "WEBHOOK_SECRET", "ORGANIZER_PASSWORD"] as const).filter(
      (key) => cfg[key].toLowerCase().includes("change-me"),
    );
    if (placeholders.length > 0) {
      console.warn(
        `[config] WARNING: ${placeholders.join(", ")} still use the .env.example placeholder; ` +
          "fine for a local demo, never for a real deployment.",
      );
    }
  }
  return cfg;
}

export const config = loadConfig();
export type Config = typeof config;
