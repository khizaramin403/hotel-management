import { ipKeyGenerator, limiter } from "@hotel/service-kit";
import type { Request, RequestHandler } from "express";
import type Redis from "ioredis";

const ONE_MINUTE_MS = 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * ONE_MINUTE_MS;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;

export interface AuthRateLimitersOptions {
  redis: Redis;
  prefix?: string;
}

export interface AuthRateLimiters {
  loginLimiter: RequestHandler;
  registerLimiter: RequestHandler;
  refreshLimiter: RequestHandler;
  generalLimiter: RequestHandler;
}

function extractNormalizedEmail(req: Request): string {
  const body = req.body as Record<string, unknown> | undefined;
  const email = body?.email;
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function isDedicatedRateLimitedRoute(req: Request): boolean {
  if (req.method !== "POST") {
    return false;
  }
  const normalizedPath = req.path.replace(/\/+$/, "");
  return (
    normalizedPath === "/login" || normalizedPath === "/register" || normalizedPath === "/refresh"
  );
}

/** Creates the Redis-backed rate limiters for auth endpoints. */
export function createAuthRateLimiters(options: AuthRateLimitersOptions): AuthRateLimiters {
  const { redis, prefix } = options;

  return {
    loginLimiter: limiter({
      name: "auth:login",
      windowMs: FIFTEEN_MINUTES_MS,
      max: 10,
      redis,
      prefix,
      keyGenerator: (req) =>
        `${ipKeyGenerator(req.ip ?? "127.0.0.1")}:${extractNormalizedEmail(req)}`,
    }),
    registerLimiter: limiter({
      name: "auth:register",
      windowMs: ONE_HOUR_MS,
      max: 5,
      redis,
      prefix,
    }),
    refreshLimiter: limiter({
      name: "auth:refresh",
      windowMs: FIFTEEN_MINUTES_MS,
      max: 30,
      redis,
      prefix,
    }),
    generalLimiter: limiter({
      name: "auth:general",
      windowMs: ONE_MINUTE_MS,
      max: 100,
      redis,
      prefix,
      skip: isDedicatedRateLimitedRoute,
    }),
  };
}
