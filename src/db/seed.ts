import { config } from "../config";
import { hashPassword } from "../modules/auth/service";
import { sqlClient } from "./client";

/**
 * Idempotent: creates the organizer account, or resets its password/role to match env.
 * ORGANIZER accounts can only come from here; public registration always creates BUYERs.
 */
const email = config.ORGANIZER_EMAIL.trim().toLowerCase();
const passwordHash = await hashPassword(config.ORGANIZER_PASSWORD);

await sqlClient`
  INSERT INTO users (email, name, password_hash, role)
  VALUES (${email}, ${config.ORGANIZER_NAME}, ${passwordHash}, 'ORGANIZER')
  ON CONFLICT (email) DO UPDATE
    SET password_hash = EXCLUDED.password_hash, role = 'ORGANIZER', name = EXCLUDED.name
`;
console.log(`[seed] organizer ready: ${email}`);
await sqlClient.end();
