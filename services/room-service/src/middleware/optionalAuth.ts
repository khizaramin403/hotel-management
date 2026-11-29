import {
  AppError,
  parseCookies,
  UnauthenticatedError,
  verifyAccessToken,
} from "@hotel/service-kit";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export interface OptionalAuthenticateOptions {
  secret?: string;
}

function extractAccessToken(req: Request): string | null {
  const parsedCookies = (req as Request & { cookies?: Record<string, unknown> }).cookies;
  const fromCookieParser = parsedCookies?.access_token;
  if (typeof fromCookieParser === "string" && fromCookieParser.trim().length > 0) {
    return fromCookieParser.trim();
  }

  const fromHeader = parseCookies(req.headers.cookie).access_token;
  if (typeof fromHeader === "string" && fromHeader.trim().length > 0) {
    return fromHeader.trim();
  }

  return null;
}

/**
 * Middleware for public endpoints that attaches `req.user` when a valid `access_token`
 * cookie is present and silently continues as anonymous otherwise.
 */
export function createOptionalAuthenticate(
  options: OptionalAuthenticateOptions = {},
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = extractAccessToken(req);
    if (!token) {
      next();
      return;
    }

    try {
      req.user = verifyAccessToken(token, options.secret);
      next();
    } catch (err: unknown) {
      if (err instanceof UnauthenticatedError) {
        req.user = undefined;
        next();
        return;
      }
      if (err instanceof AppError && !err.isOperational) {
        next(err);
        return;
      }
      req.user = undefined;
      next();
    }
  };
}
