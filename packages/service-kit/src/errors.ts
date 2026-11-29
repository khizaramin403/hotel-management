import { ERROR_CODE, type ErrorCode, type ValidationErrorDetail } from "@hotel/shared";

export interface AppErrorOptions {
  details?: ValidationErrorDetail[];
  isOperational?: boolean;
  retryAfterSeconds?: number;
  cause?: unknown;
}

/** Base operational error mapped to the shared API error envelope. */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details?: ValidationErrorDetail[];
  readonly isOperational: boolean;
  readonly retryAfterSeconds?: number;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    options?: AppErrorOptions | ValidationErrorDetail[],
  ) {
    const normalizedOptions: AppErrorOptions = Array.isArray(options)
      ? { details: options }
      : (options ?? {});
    super(
      message,
      normalizedOptions.cause !== undefined ? { cause: normalizedOptions.cause } : undefined,
    );
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = normalizedOptions.details;
    this.isOperational = normalizedOptions.isOperational ?? true;
    this.retryAfterSeconds = normalizedOptions.retryAfterSeconds;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** 400 Bad Request error (defaults to `BAD_REQUEST`). */
export class BadRequestError extends AppError {
  constructor(message = "Bad request", code: ErrorCode = ERROR_CODE.BAD_REQUEST) {
    super(400, code, message);
  }
}

/** 401 Unauthenticated error (defaults to `UNAUTHENTICATED`). */
export class UnauthenticatedError extends AppError {
  constructor(message = "Authentication required", code: ErrorCode = ERROR_CODE.UNAUTHENTICATED) {
    super(401, code, message);
  }
}

/** 403 Forbidden error (`FORBIDDEN`). */
export class ForbiddenError extends AppError {
  constructor(message = "Forbidden", code: ErrorCode = ERROR_CODE.FORBIDDEN) {
    super(403, code, message);
  }
}

/** 404 Not Found error (`NOT_FOUND`). */
export class NotFoundError extends AppError {
  constructor(message = "Not found", code: ErrorCode = ERROR_CODE.NOT_FOUND) {
    super(404, code, message);
  }
}

/** 409 Conflict error (defaults to `INVALID_STATE`). */
export class ConflictError extends AppError {
  constructor(message = "Conflict", code: ErrorCode = ERROR_CODE.INVALID_STATE) {
    super(409, code, message);
  }
}

/** 422 Validation error (`VALIDATION_ERROR`) carrying field-level details. */
export class ValidationError extends AppError {
  constructor(
    detailsOrMessage: ValidationErrorDetail[] | string = "Invalid input",
    messageOrDetails?: string | ValidationErrorDetail[],
  ) {
    const details = Array.isArray(detailsOrMessage)
      ? detailsOrMessage
      : Array.isArray(messageOrDetails)
        ? messageOrDetails
        : [];
    const message =
      typeof detailsOrMessage === "string"
        ? detailsOrMessage
        : typeof messageOrDetails === "string"
          ? messageOrDetails
          : "Invalid input";

    super(422, ERROR_CODE.VALIDATION_ERROR, message, { details });
  }
}

/** 429 Rate Limited error (`RATE_LIMITED`) with optional `Retry-After` seconds. */
export class RateLimitedError extends AppError {
  constructor(message = "Too many requests", retryAfterSeconds?: number) {
    super(429, ERROR_CODE.RATE_LIMITED, message, { retryAfterSeconds });
  }
}

export {
  BadRequestError as BadRequest,
  UnauthenticatedError as Unauthenticated,
  ForbiddenError as Forbidden,
  NotFoundError as NotFound,
  ConflictError as Conflict,
  ValidationError as Validation,
  RateLimitedError as RateLimited,
};
