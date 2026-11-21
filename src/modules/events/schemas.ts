import { z } from "zod";
import { ticketKind } from "../../db/schema";

export const ticketTypeInput = z.object({
  kind: z.enum(ticketKind.enumValues),
  /** Price in IDR (whole rupiah). */
  price: z.number().int().min(0).max(100_000_000),
  quota: z.number().int().min(1).max(100_000),
});

export const createEventSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).default(""),
  venue: z.string().trim().min(1).max(200),
  startsAt: z.iso
    .datetime({ offset: true })
    .transform((s) => new Date(s))
    .refine((d) => d.getTime() > Date.now(), { message: "startsAt must be in the future" }),
  ticketTypes: z
    .array(ticketTypeInput)
    .min(1)
    .max(2)
    .refine((types) => new Set(types.map((t) => t.kind)).size === types.length, {
      message: "Each ticket kind (REGULAR, VIP) may appear at most once",
    }),
});

export type CreateEventInput = z.infer<typeof createEventSchema>;
