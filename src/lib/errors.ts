import type { ContentfulStatusCode } from "hono/utils/http-status";

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "EMAIL_TAKEN"
  | "SOLD_OUT"
  | "TICKET_LIMIT_EXCEEDED"
  | "ORDER_NOT_PENDING"
  | "ORDER_EXPIRED"
  | "SALES_CLOSED"
  | "INTERNAL_ERROR";

const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  EMAIL_TAKEN: 409,
  SOLD_OUT: 409,
  TICKET_LIMIT_EXCEEDED: 409,
  ORDER_NOT_PENDING: 409,
  ORDER_EXPIRED: 409,
  SALES_CLOSED: 409,
  INTERNAL_ERROR: 500,
};

/** A domain error that maps to a stable error code and HTTP status. */
export class AppError extends Error {
  readonly status: ContentfulStatusCode;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
    this.status = STATUS[code];
  }
}
