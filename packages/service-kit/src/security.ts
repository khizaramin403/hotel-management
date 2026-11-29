import crypto from "node:crypto";
import { ERROR_CODE } from "@hotel/shared";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { AppError, ForbiddenError } from "./errors";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Parses comma-separated or array origin settings into normalized origin strings. */
export function parseAllowedOrigins(rawOrigins: string | readonly string[] | undefined): string[] {
  if (!rawOrigins) {
    return [];
  }

  const list = typeof rawOrigins === "string" ? rawOrigins.split(",") : rawOrigins;
  return list.map(normalizeOrigin).filter((item) => item.length > 0);
}

function runOriginCheck(
  req: Request,
  next: NextFunction,
  configuredOrigins?: string | readonly string[],
): void {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const originHeader = req.headers.origin;
  if (originHeader === undefined) {
    next();
    return;
  }

  const allowed = parseAllowedOrigins(configuredOrigins ?? process.env.ALLOWED_ORIGINS);
  const candidate = Array.isArray(originHeader) ? "" : normalizeOrigin(originHeader);

  if (candidate.length === 0 || !allowed.includes(candidate)) {
    next(new ForbiddenError("Origin not allowed"));
    return;
  }

  next();
}

/** Middleware verifying that state-changing requests with an `Origin` header match `ALLOWED_ORIGINS`. */
export function originCheck(req: Request, res: Response, next: NextFunction): void;
export function originCheck(allowedOrigins?: string | readonly string[]): RequestHandler;
export function originCheck(
  arg1?: Request | string | readonly string[],
  _res?: Response,
  next?: NextFunction,
): RequestHandler | void {
  if (typeof next === "function" && arg1 && typeof arg1 === "object" && "headers" in arg1) {
    runOriginCheck(arg1, next);
    return;
  }

  const configuredOrigins = arg1 as string | readonly string[] | undefined;
  return (req: Request, _resArg: Response, nextFn: NextFunction): void => {
    runOriginCheck(req, nextFn, configuredOrigins);
  };
}

function constantTimeMatch(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function runInternalCheck(req: Request, next: NextFunction, configuredKey?: string): void {
  const expectedKey = (configuredKey ?? process.env.INTERNAL_KEY ?? "").trim();
  if (expectedKey.length === 0) {
    next(
      new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal key is not configured", {
        isOperational: false,
      }),
    );
    return;
  }

  const rawHeader = req.headers["x-internal-key"];
  const providedKey = typeof rawHeader === "string" ? rawHeader.trim() : "";

  if (providedKey.length === 0 || !constantTimeMatch(providedKey, expectedKey)) {
    next(new ForbiddenError("Forbidden"));
    return;
  }

  next();
}

/** Middleware restricting internal endpoints to callers supplying a valid `x-internal-key` header. */
export function internalOnly(req: Request, res: Response, next: NextFunction): void;
export function internalOnly(expectedKey?: string): RequestHandler;
export function internalOnly(
  arg1?: Request | string,
  _res?: Response,
  next?: NextFunction,
): RequestHandler | void {
  if (typeof next === "function" && arg1 && typeof arg1 === "object" && "headers" in arg1) {
    runInternalCheck(arg1, next);
    return;
  }

  const configuredKey = typeof arg1 === "string" ? arg1 : undefined;
  return (req: Request, _resArg: Response, nextFn: NextFunction): void => {
    runInternalCheck(req, nextFn, configuredKey);
  };
}
