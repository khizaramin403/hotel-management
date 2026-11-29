import {
  ERROR_CODE,
  type ErrorCode,
  type ErrorResponse,
  type ValidationErrorDetail,
} from "@hotel/shared";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import { AppError, RateLimitedError } from "./errors";
import { createLogger, type Logger } from "./logger";

export interface SentryErrorContext {
  requestId?: string;
  method: string;
  path: string;
  statusCode: number;
  code: ErrorCode;
}

export type ErrorReporter = (error: unknown, context: SentryErrorContext) => void;

export interface ErrorHandlerOptions {
  logger?: Logger;
  captureException?: ErrorReporter;
}

let defaultLogger: Logger | null = null;
let registeredErrorReporter: ErrorReporter | null = null;

function getDefaultLogger(): Logger {
  if (!defaultLogger) {
    defaultLogger = createLogger("service-kit");
  }
  return defaultLogger;
}

/** Registers or clears an optional error-reporting hook (such as Sentry) used by the default `errorHandler`. */
export function setErrorReporter(reporter: ErrorReporter | null): void {
  registeredErrorReporter = reporter;
}

function isMalformedJsonError(err: unknown): boolean {
  if (!(err instanceof SyntaxError)) {
    return false;
  }
  const record = err as SyntaxError & { status?: unknown; statusCode?: unknown; type?: unknown };
  return (
    record.type === "entity.parse.failed" ||
    ((record.status === 400 || record.statusCode === 400) && "body" in record)
  );
}

function resolveRequestId(req: Request): string | undefined {
  if (typeof req.requestId === "string" && req.requestId.length > 0) {
    return req.requestId;
  }
  const header = req.headers["x-request-id"];
  if (typeof header === "string" && header.trim().length > 0) {
    return header.trim();
  }
  return undefined;
}

function buildErrorBody(
  code: ErrorCode,
  message: string,
  details?: ValidationErrorDetail[],
): ErrorResponse {
  if (code === ERROR_CODE.VALIDATION_ERROR && details && details.length > 0) {
    return {
      success: false,
      error: {
        code,
        message,
        details,
      },
    };
  }

  return {
    success: false,
    error: {
      code,
      message,
    },
  };
}

/** Creates an Express 5 error-handling middleware that returns the API error envelope and hides internal failures. */
export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const reqId = resolveRequestId(req);
    if (reqId && !res.getHeader("x-request-id")) {
      res.setHeader("x-request-id", reqId);
    }

    let statusCode = 500;
    let code: ErrorCode = ERROR_CODE.INTERNAL_ERROR;
    let message = "Internal server error";
    let details: ValidationErrorDetail[] | undefined;
    let isOperational = false;

    if (err instanceof AppError) {
      statusCode = err.statusCode;
      code = err.code;
      message = err.message;
      details = err.details;
      isOperational = err.isOperational;

      if (err instanceof RateLimitedError && err.retryAfterSeconds !== undefined) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
      }
    } else if (isMalformedJsonError(err)) {
      statusCode = 400;
      code = ERROR_CODE.BAD_REQUEST;
      message = "Malformed JSON";
      isOperational = true;
    }

    const log = options.logger ?? getDefaultLogger();
    const logMeta = {
      requestId: reqId,
      method: req.method,
      path: req.originalUrl,
      statusCode,
      code,
    };

    if (statusCode >= 500) {
      log.error({ ...logMeta, err }, "request error");
    } else {
      log.warn(logMeta, message);
    }

    const reporter = options.captureException ?? registeredErrorReporter;
    if (reporter && (statusCode >= 500 || !isOperational)) {
      try {
        reporter(err, {
          requestId: reqId,
          method: req.method,
          path: req.originalUrl,
          statusCode,
          code,
        });
      } catch (reportErr) {
        log.error({ ...logMeta, err: reportErr }, "error reporter failed");
      }
    }

    res.status(statusCode).json(buildErrorBody(code, message, details));
  };
}

/** Default Express 5 error-handling middleware using the shared logger and optional error reporter hook. */
export const errorHandler: ErrorRequestHandler = createErrorHandler();

/** Express 404 middleware returning the standard `NOT_FOUND` JSON envelope. */
export const notFoundHandler: RequestHandler = (req: Request, res: Response): void => {
  const reqId = resolveRequestId(req);
  if (reqId && !res.getHeader("x-request-id")) {
    res.setHeader("x-request-id", reqId);
  }
  res.status(404).json(buildErrorBody(ERROR_CODE.NOT_FOUND, "Route not found"));
};
