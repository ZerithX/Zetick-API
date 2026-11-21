import { z } from "zod";
import { ticketKind } from "../../db/schema";

/** Business rule: one buyer may hold at most this many tickets per event (PAID + live PENDING). */
export const MAX_TICKETS_PER_BUYER_PER_EVENT = 4;

export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        kind: z.enum(ticketKind.enumValues),
        quantity: z.number().int().min(1).max(MAX_TICKETS_PER_BUYER_PER_EVENT),
      }),
    )
    .min(1)
    .max(2)
    .refine((items) => new Set(items.map((i) => i.kind)).size === items.length, {
      message: "Each ticket kind may appear at most once",
    })
    .refine(
      (items) => items.reduce((n, i) => n + i.quantity, 0) <= MAX_TICKETS_PER_BUYER_PER_EVENT,
      {
        message: `An order may contain at most ${MAX_TICKETS_PER_BUYER_PER_EVENT} tickets`,
      },
    ),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
