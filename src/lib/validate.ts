import type { Context } from "hono";
import { z } from "zod";
import { AppError } from "./errors";

/** Parse and validate a JSON body. Malformed JSON is reported like any other validation error. */
export async function parseJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new AppError("VALIDATION_ERROR", "Request body must be valid JSON");
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new AppError("VALIDATION_ERROR", "Invalid request", result.error.issues);
  }
  return result.data;
}

/** Validate a path/query value (e.g. a UUID route param). */
export function parseParam<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError("VALIDATION_ERROR", "Invalid parameter", result.error.issues);
  }
  return result.data;
}

const uuidSchema = z.uuid();

/** A malformed id can't match any row, so it is reported as 404 rather than leaking a DB cast error. */
export function parseId(value: string | undefined, resource: string): string {
  const result = uuidSchema.safeParse(value);
  if (!result.success) throw new AppError("NOT_FOUND", `${resource} not found`);
  return result.data;
}
