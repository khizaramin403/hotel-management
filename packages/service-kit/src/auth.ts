import { ERROR_CODE, roleSchema, type Role } from "@hotel/shared";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { AppError, ForbiddenError, UnauthenticatedError } from "./errors";
import type { AuthUser } from "./types";

const accessTokenPayloadSchema = z.object({
  id: z.number().int().positive(),
  role: roleSchema,
  name: z.string().min(1),
  email: z.email(),
});

export interface AuthenticateOptions {
  secret?: string;
}

/** Parses a `Cookie` header string into decoded key-value pairs. */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = trimmed.slice(0, eqIndex).trim();
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }

  return cookies;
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

/** Verifies an access token JWT and returns the typed `AuthUser`, throwing `TOKEN_EXPIRED` or `UNAUTHENTICATED`. */
export function verifyAccessToken(token: string, secret?: string): AuthUser {
  const resolvedSecret = secret ?? process.env.JWT_ACCESS_SECRET;
  if (!resolvedSecret || resolvedSecret.trim().length === 0) {
    throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "JWT access secret is not configured", {
      isOperational: false,
    });
  }

  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, resolvedSecret, { algorithms: ["HS256"] });
  } catch (err: unknown) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new UnauthenticatedError("Access token expired", ERROR_CODE.TOKEN_EXPIRED);
    }
    throw new UnauthenticatedError("Invalid access token", ERROR_CODE.UNAUTHENTICATED);
  }

  const parsed = accessTokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new UnauthenticatedError("Invalid access token", ERROR_CODE.UNAUTHENTICATED);
  }

  return {
    id: parsed.data.id,
    role: parsed.data.role,
    name: parsed.data.name,
    email: parsed.data.email,
  };
}

/** Creates an authentication middleware reading the `access_token` cookie and setting `req.user`. */
export function createAuthenticate(options: AuthenticateOptions = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = extractAccessToken(req);
    if (!token) {
      next(new UnauthenticatedError("Authentication required", ERROR_CODE.UNAUTHENTICATED));
      return;
    }

    try {
      req.user = verifyAccessToken(token, options.secret);
      next();
    } catch (err: unknown) {
      next(err);
    }
  };
}

/** Express middleware that verifies the `access_token` cookie using `JWT_ACCESS_SECRET` and populates `req.user`. */
export const authenticate: RequestHandler = createAuthenticate();

/** Express middleware enforcing that `req.user` holds one of the allowed roles. */
export function authorize(...roles: Role[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthenticatedError("Authentication required", ERROR_CODE.UNAUTHENTICATED));
      return;
    }

    if (!roles.includes(req.user.role)) {
      next(new ForbiddenError("Insufficient permissions"));
      return;
    }

    next();
  };
}
