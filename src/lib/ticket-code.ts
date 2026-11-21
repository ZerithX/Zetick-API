const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 10;

/**
 * A random, unguessable ticket code, e.g. `TKT-7KQ2M9X4HB` (50 bits of entropy).
 *
 * Deliberately independent of any database id: the code is what a holder shows at the
 * door, so it must not reveal order ids, sequence, or creation time. Uniqueness is still
 * enforced by a UNIQUE constraint on `tickets.code`.
 */
export function generateTicketCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(LENGTH));
  let code = "";
  for (const byte of bytes) code += ALPHABET[byte & 31];
  return `TKT-${code}`;
}
