import crypto from "node:crypto";
import type { User } from "@hotel/shared";
import type { CookieOptions } from "express";
import jwt, { type SignOptions } from "jsonwebtoken";

export const ACCESS_COOKIE_NAME = "access_token";
export const REFRESH_COOKIE_NAME = "refresh_token";
export const REFRESH_COOKIE_PATH = "/api/v1/auth";
export const ACCESS_TOKEN_MAX_AGE_MS = 15 * 60 * 1000;
export const REFRESH_TOKEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_BYTES = 48;

export type AccessTokenUser = Pick<User, "id" | "role" | "name" | "email">;

export interface RefreshTokenPair {
  token: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface TokenServiceConfig {
  accessSecret?: string;
  accessTtl?: SignOptions["expiresIn"];
  isProduction?: boolean;
}

export interface TokenService {
  signAccess(user: AccessTokenUser): string;
  signRefresh(): RefreshTokenPair;
  hashRefreshToken(rawToken: string): string;
  getAccessCookieOptions(): CookieOptions;
  getRefreshCookieOptions(): CookieOptions;
  getClearAccessCookieOptions(): CookieOptions;
  getClearRefreshCookieOptions(): CookieOptions;
}

/** Hashes a raw refresh token string with SHA-256 hex for database storage and lookup. */
export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** Signs a 15-minute JWT access token containing the user identity and role claims. */
export function signAccess(
  user: AccessTokenUser,
  options: Pick<TokenServiceConfig, "accessSecret" | "accessTtl"> = {},
): string {
  const secret = (options.accessSecret ?? process.env.JWT_ACCESS_SECRET ?? "").trim();
  if (!secret) {
    throw new Error("JWT_ACCESS_SECRET is not configured");
  }

  const rawTtl = options.accessTtl ?? (process.env.JWT_ACCESS_TTL as SignOptions["expiresIn"]);
  const expiresIn: SignOptions["expiresIn"] = rawTtl || "15m";

  return jwt.sign(
    {
      id: user.id,
      role: user.role,
      name: user.name,
      email: user.email,
    },
    secret,
    {
      algorithm: "HS256",
      expiresIn,
    },
  );
}

/** Generates a 48-byte random refresh token, its SHA-256 hash, and its 7-day expiry timestamp. */
export function signRefresh(): RefreshTokenPair {
  const token = crypto.randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
  const tokenHash = hashRefreshToken(token);
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_MAX_AGE_MS);
  return { token, tokenHash, expiresAt };
}

/** Builds cookie options for the short-lived `access_token` cookie. */
export function getAccessCookieOptions(
  isProduction = process.env.NODE_ENV === "production",
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
    maxAge: ACCESS_TOKEN_MAX_AGE_MS,
  };
}

/** Builds cookie options for the `refresh_token` cookie scoped to `/api/v1/auth`. */
export function getRefreshCookieOptions(
  isProduction = process.env.NODE_ENV === "production",
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TOKEN_MAX_AGE_MS,
  };
}

/** Returns cookie options for clearing the `access_token` cookie. */
export function getClearAccessCookieOptions(
  isProduction = process.env.NODE_ENV === "production",
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: "/",
  };
}

/** Returns cookie options for clearing the `refresh_token` cookie on `/api/v1/auth`. */
export function getClearRefreshCookieOptions(
  isProduction = process.env.NODE_ENV === "production",
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    path: REFRESH_COOKIE_PATH,
  };
}

/** Returns cookie options for either `"access"` or `"refresh"` token cookies. */
export function getAuthCookieOptions(
  kind: "access" | "refresh",
  isProduction = process.env.NODE_ENV === "production",
): CookieOptions {
  return kind === "access"
    ? getAccessCookieOptions(isProduction)
    : getRefreshCookieOptions(isProduction);
}

/** Creates a bound token service instance for signing tokens and generating cookie options. */
export function createTokenService(config: TokenServiceConfig = {}): TokenService {
  return {
    signAccess: (user) =>
      signAccess(user, {
        accessSecret: config.accessSecret,
        accessTtl: config.accessTtl,
      }),
    signRefresh: () => signRefresh(),
    hashRefreshToken,
    getAccessCookieOptions: () => getAccessCookieOptions(config.isProduction),
    getRefreshCookieOptions: () => getRefreshCookieOptions(config.isProduction),
    getClearAccessCookieOptions: () => getClearAccessCookieOptions(config.isProduction),
    getClearRefreshCookieOptions: () => getClearRefreshCookieOptions(config.isProduction),
  };
}
