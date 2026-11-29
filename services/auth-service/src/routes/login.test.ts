import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool, verifyAccessToken } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { refreshTokenModel } from "../models/refreshTokenModel";
import {
  ACCESS_COOKIE_NAME,
  ACCESS_TOKEN_MAX_AGE_MS,
  getAccessCookieOptions,
  getAuthCookieOptions,
  getRefreshCookieOptions,
  hashRefreshToken,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_MAX_AGE_MS,
  signAccess,
  signRefresh,
} from "../services/tokenService";

const TEST_ACCESS_SECRET = "login-test-access-secret-123456";

function loadDatabaseUrlFromRootEnv(): string {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }

  let current = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, ".env");
    if (fs.existsSync(candidate)) {
      const content = fs.readFileSync(candidate, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) {
          continue;
        }
        const eqIndex = trimmed.indexOf("=");
        if (eqIndex <= 0) {
          continue;
        }
        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
          (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
        ) {
          value = value.slice(1, -1);
        }
        if (key === "DATABASE_URL" && value) {
          return value;
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new Error("DATABASE_URL is required to run auth-service login tests");
}

function makeTestEmail(tag: string): string {
  return `logintest-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

function extractSetCookieMap(headerValue: string[] | string | undefined): Record<string, string> {
  const list = Array.isArray(headerValue) ? headerValue : headerValue ? [headerValue] : [];
  const map: Record<string, string> = {};
  for (const raw of list) {
    const firstPart = raw.split(";")[0] ?? "";
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx > 0) {
      map[firstPart.slice(0, eqIdx).trim()] = raw;
    }
  }
  return map;
}

function extractCookieValue(rawSetCookie: string): string {
  const firstPart = rawSetCookie.split(";")[0] ?? "";
  const eqIdx = firstPart.indexOf("=");
  return decodeURIComponent(firstPart.slice(eqIdx + 1));
}

describe("tokenService", () => {
  it("signs a 15-minute access JWT verifiable by service-kit", () => {
    const token = signAccess(
      { id: 12, role: "guest", name: "Guest", email: "guest@example.com" },
      { accessSecret: TEST_ACCESS_SECRET, accessTtl: "15m" },
    );

    const verified = verifyAccessToken(token, TEST_ACCESS_SECRET);
    expect(verified).toEqual({
      id: 12,
      role: "guest",
      name: "Guest",
      email: "guest@example.com",
    });

    const decoded = jwt.decode(token) as jwt.JwtPayload;
    expect(decoded.exp).toBeDefined();
    expect(decoded.iat).toBeDefined();
    expect((decoded.exp ?? 0) - (decoded.iat ?? 0)).toBe(900);
  });

  it("generates a 48-byte random refresh token, SHA-256 hash, and 7-day expiry", () => {
    const before = Date.now();
    const pair = signRefresh();
    const after = Date.now();

    expect(Buffer.from(pair.token, "base64url").length).toBe(48);
    expect(pair.tokenHash).toBe(
      crypto.createHash("sha256").update(pair.token, "utf8").digest("hex"),
    );
    expect(pair.tokenHash).not.toBe(pair.token);
    expect(pair.expiresAt.getTime()).toBeGreaterThanOrEqual(before + REFRESH_TOKEN_MAX_AGE_MS - 50);
    expect(pair.expiresAt.getTime()).toBeLessThanOrEqual(after + REFRESH_TOKEN_MAX_AGE_MS + 50);
  });

  it("builds httpOnly, SameSite=Lax, environment-aware Secure, and path-scoped cookie options", () => {
    expect(getAccessCookieOptions(false)).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/",
      maxAge: ACCESS_TOKEN_MAX_AGE_MS,
    });
    expect(getAccessCookieOptions(true).secure).toBe(true);

    expect(getRefreshCookieOptions(false)).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_TOKEN_MAX_AGE_MS,
    });
    expect(getRefreshCookieOptions(true).secure).toBe(true);
    expect(getAuthCookieOptions("access", false)).toEqual(getAccessCookieOptions(false));
    expect(getAuthCookieOptions("refresh", true)).toEqual(getRefreshCookieOptions(true));
  });

  it("throws when JWT_ACCESS_SECRET is missing", () => {
    const previous = process.env.JWT_ACCESS_SECRET;
    process.env.JWT_ACCESS_SECRET = "";
    try {
      expect(() =>
        signAccess(
          { id: 1, role: "guest", name: "Guest", email: "guest@example.com" },
          { accessSecret: "   " },
        ),
      ).toThrow("JWT_ACCESS_SECRET is not configured");
    } finally {
      if (previous === undefined) {
        delete process.env.JWT_ACCESS_SECRET;
      } else {
        process.env.JWT_ACCESS_SECRET = previous;
      }
    }
  });
});

describe("POST /api/v1/auth/login", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "auth");
    const logger = createLogger("auth-service-login-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      jwtAccessTtl: "15m",
      isProduction: false,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'logintest-%@example.com'");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'logintest-%@example.com'");
    await pool.end();
  });

  it("logs in successfully, sets httpOnly cookies with proper flags, and stores hashed refresh token in DB", async () => {
    const email = makeTestEmail("ok");
    const registerRes = await request(app).post("/api/v1/auth/register").send({
      name: "Login User",
      email,
      password: "Password1",
    });
    expect(registerRes.status).toBe(201);
    const userId = registerRes.body.data.user.id as number;

    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email: email.toUpperCase(),
      password: "Password1",
    });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body).toEqual({
      success: true,
      data: {
        user: {
          id: userId,
          name: "Login User",
          email,
          role: "guest",
          createdAt: expect.any(String),
        },
      },
    });
    expect(JSON.stringify(loginRes.body)).not.toContain("password");

    const cookies = extractSetCookieMap(loginRes.headers["set-cookie"]);
    const rawAccessHeader = cookies[ACCESS_COOKIE_NAME];
    const rawRefreshHeader = cookies[REFRESH_COOKIE_NAME];

    expect(rawAccessHeader).toBeDefined();
    expect(rawAccessHeader).toContain("HttpOnly");
    expect(rawAccessHeader).toContain("SameSite=Lax");
    expect(rawAccessHeader).toContain("Path=/");
    expect(rawAccessHeader).not.toContain("Secure");

    expect(rawRefreshHeader).toBeDefined();
    expect(rawRefreshHeader).toContain("HttpOnly");
    expect(rawRefreshHeader).toContain("SameSite=Lax");
    expect(rawRefreshHeader).toContain("Path=/api/v1/auth");
    expect(rawRefreshHeader).not.toContain("Secure");

    const accessValue = extractCookieValue(rawAccessHeader ?? "");
    const refreshValue = extractCookieValue(rawRefreshHeader ?? "");

    const decodedUser = verifyAccessToken(accessValue, TEST_ACCESS_SECRET);
    expect(decodedUser).toEqual({
      id: userId,
      role: "guest",
      name: "Login User",
      email,
    });

    const expectedHash = hashRefreshToken(refreshValue);
    const storedToken = await refreshTokenModel.find(pool, expectedHash);
    expect(storedToken).not.toBeNull();
    expect(storedToken?.userId).toBe(userId);
    expect(storedToken?.tokenHash).toBe(expectedHash);
    expect(storedToken?.tokenHash).not.toBe(refreshValue);
    expect(storedToken?.revokedAt).toBeNull();
    expect(storedToken?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it("sets the Secure flag on both cookies when isProduction is true", async () => {
    const email = makeTestEmail("prod");
    await request(app).post("/api/v1/auth/register").send({
      name: "Prod User",
      email,
      password: "Password1",
    });

    const prodApp = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000",
      logger: createLogger("auth-service-prod-test", { level: "silent", pretty: false }),
      jwtAccessSecret: TEST_ACCESS_SECRET,
      jwtAccessTtl: "15m",
      isProduction: true,
    });

    const res = await request(prodApp).post("/api/v1/auth/login").send({
      email,
      password: "Password1",
    });
    expect(res.status).toBe(200);

    const cookies = extractSetCookieMap(res.headers["set-cookie"]);
    expect(cookies[ACCESS_COOKIE_NAME]).toContain("Secure");
    expect(cookies[REFRESH_COOKIE_NAME]).toContain("Secure");
  });

  it("returns 401 UNAUTHENTICATED with identical message for wrong password and unknown email", async () => {
    const email = makeTestEmail("wrongpw");
    await request(app).post("/api/v1/auth/register").send({
      name: "Wrong Pw User",
      email,
      password: "Password1",
    });

    const wrongPwRes = await request(app).post("/api/v1/auth/login").send({
      email,
      password: "WrongPassword1",
    });

    expect(wrongPwRes.status).toBe(401);
    expect(wrongPwRes.headers["set-cookie"]).toBeUndefined();
    expect(wrongPwRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.UNAUTHENTICATED,
        message: "Email or password is incorrect",
      },
    });

    const verifySpy = jest.spyOn(argon2, "verify");
    const unknownEmailRes = await request(app)
      .post("/api/v1/auth/login")
      .send({
        email: makeTestEmail("unknown"),
        password: "Password1",
      });

    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(unknownEmailRes.status).toBe(401);
    expect(unknownEmailRes.headers["set-cookie"]).toBeUndefined();
    expect(unknownEmailRes.body).toEqual(wrongPwRes.body);
  });

  it("returns 422 VALIDATION_ERROR for invalid login payload", async () => {
    const res = await request(app).post("/api/v1/auth/login").send({
      email: "bad-email",
      password: "",
    });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "email" }),
        expect.objectContaining({ field: "password" }),
      ]),
    );
  });
});
