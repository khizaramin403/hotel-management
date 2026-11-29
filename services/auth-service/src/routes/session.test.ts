import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { refreshTokenModel } from "../models/refreshTokenModel";
import {
  ACCESS_COOKIE_NAME,
  hashRefreshToken,
  REFRESH_COOKIE_NAME,
} from "../services/tokenService";

const TEST_ACCESS_SECRET = "session-test-access-secret-123456";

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

  throw new Error("DATABASE_URL is required to run auth-service session tests");
}

function makeTestEmail(tag: string): string {
  return `sessiontest-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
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

describe("GET /api/v1/auth/me, POST /refresh, POST /logout", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "auth");
    const logger = createLogger("auth-service-session-test", { level: "silent", pretty: false });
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
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'sessiontest-%@example.com'");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'sessiontest-%@example.com'");
    await pool.end();
  });

  async function registerAndLogin(tag: string): Promise<{
    userId: number;
    email: string;
    accessToken: string;
    refreshToken: string;
  }> {
    const email = makeTestEmail(tag);
    const registerRes = await request(app).post("/api/v1/auth/register").send({
      name: "Session User",
      email,
      password: "Password1",
    });
    expect(registerRes.status).toBe(201);
    const userId = registerRes.body.data.user.id as number;

    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email,
      password: "Password1",
    });
    expect(loginRes.status).toBe(200);

    const cookies = extractSetCookieMap(loginRes.headers["set-cookie"]);
    return {
      userId,
      email,
      accessToken: extractCookieValue(cookies[ACCESS_COOKIE_NAME] ?? ""),
      refreshToken: extractCookieValue(cookies[REFRESH_COOKIE_NAME] ?? ""),
    };
  }

  it("handles GET /me with valid cookie, without cookie, and with expired access token", async () => {
    const { userId, email, accessToken } = await registerAndLogin("me");

    const okRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${accessToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      success: true,
      data: {
        user: {
          id: userId,
          role: "guest",
          name: "Session User",
          email,
        },
      },
    });

    const missingRes = await request(app).get("/api/v1/auth/me");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const expiredAccessToken = jwt.sign(
      { id: userId, role: "guest", name: "Session User", email },
      TEST_ACCESS_SECRET,
      { expiresIn: -10 },
    );
    const expiredRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${expiredAccessToken}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe(ERROR_CODE.TOKEN_EXPIRED);
  });

  it("rotates refresh tokens and detects reuse of a revoked token by revoking all user tokens", async () => {
    const { userId, email, refreshToken: token1 } = await registerAndLogin("rotate");

    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${token1}`);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body).toEqual({
      success: true,
      data: {
        user: {
          id: userId,
          name: "Session User",
          email,
          role: "guest",
          createdAt: expect.any(String),
        },
      },
    });

    const rotatedCookies = extractSetCookieMap(refreshRes.headers["set-cookie"]);
    expect(rotatedCookies[ACCESS_COOKIE_NAME]).toBeDefined();
    expect(rotatedCookies[REFRESH_COOKIE_NAME]).toBeDefined();

    const token2 = extractCookieValue(rotatedCookies[REFRESH_COOKIE_NAME] ?? "");
    expect(token2).not.toBe(token1);

    const token1Record = await refreshTokenModel.find(pool, hashRefreshToken(token1));
    const token2Record = await refreshTokenModel.find(pool, hashRefreshToken(token2));
    expect(token1Record?.revokedAt).toBeInstanceOf(Date);
    expect(token2Record?.revokedAt).toBeNull();

    // Reuse of the revoked token1 must revoke all active tokens for this user (including token2) and return 401.
    const reuseRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${token1}`);
    expect(reuseRes.status).toBe(401);
    expect(reuseRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const token2AfterReuse = await refreshTokenModel.find(pool, hashRefreshToken(token2));
    expect(token2AfterReuse?.revokedAt).toBeInstanceOf(Date);

    const followUpRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${token2}`);
    expect(followUpRes.status).toBe(401);
    expect(followUpRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
  });

  it("rejects missing, unknown, and expired refresh tokens with 401", async () => {
    const { userId } = await registerAndLogin("expired-refresh");

    const missingRes = await request(app).post("/api/v1/auth/refresh");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const unknownRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=not-a-real-token`);
    expect(unknownRes.status).toBe(401);
    expect(unknownRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const expiredRaw = "expired-refresh-token-raw";
    await refreshTokenModel.create(pool, {
      userId,
      tokenHash: hashRefreshToken(expiredRaw),
      expiresAt: new Date(Date.now() - 60_000),
    });

    const expiredRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${expiredRaw}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
  });

  it("revokes refresh token, clears both cookies, and returns 204 on POST /logout", async () => {
    const { accessToken, refreshToken } = await registerAndLogin("logout");

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", [
        `${ACCESS_COOKIE_NAME}=${accessToken}`,
        `${REFRESH_COOKIE_NAME}=${refreshToken}`,
      ]);

    expect(logoutRes.status).toBe(204);
    expect(logoutRes.text).toBe("");

    const cookies = extractSetCookieMap(logoutRes.headers["set-cookie"]);
    expect(cookies[ACCESS_COOKIE_NAME]).toContain(`${ACCESS_COOKIE_NAME}=;`);
    expect(cookies[ACCESS_COOKIE_NAME]).toContain("Path=/");
    expect(cookies[ACCESS_COOKIE_NAME]).toContain("Expires=Thu, 01 Jan 1970");
    expect(cookies[ACCESS_COOKIE_NAME]).toContain("HttpOnly");

    expect(cookies[REFRESH_COOKIE_NAME]).toContain(`${REFRESH_COOKIE_NAME}=;`);
    expect(cookies[REFRESH_COOKIE_NAME]).toContain("Path=/api/v1/auth");
    expect(cookies[REFRESH_COOKIE_NAME]).toContain("Expires=Thu, 01 Jan 1970");
    expect(cookies[REFRESH_COOKIE_NAME]).toContain("HttpOnly");

    const stored = await refreshTokenModel.find(pool, hashRefreshToken(refreshToken));
    expect(stored?.revokedAt).toBeInstanceOf(Date);

    const refreshAfterLogout = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${refreshToken}`);
    expect(refreshAfterLogout.status).toBe(401);
  });

  it("returns 401 when POST /logout is called without authentication", async () => {
    const res = await request(app).post("/api/v1/auth/logout");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
  });

  it("clears cookies and returns 204 on POST /logout even without refresh cookie", async () => {
    const { accessToken, refreshToken } = await registerAndLogin("logout-no-refresh");

    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${accessToken}`);

    expect(res.status).toBe(204);
    const cookies = extractSetCookieMap(res.headers["set-cookie"]);
    expect(cookies[ACCESS_COOKIE_NAME]).toContain(`${ACCESS_COOKIE_NAME}=;`);
    expect(cookies[REFRESH_COOKIE_NAME]).toContain(`${REFRESH_COOKIE_NAME}=;`);

    const stored = await refreshTokenModel.find(pool, hashRefreshToken(refreshToken));
    expect(stored?.revokedAt).toBeNull();
  });

  it("does not allow a logged-in user to revoke another user's refresh token on POST /logout", async () => {
    const userA = await registerAndLogin("logout-owner-a");
    const userB = await registerAndLogin("logout-owner-b");

    const res = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", [
        `${ACCESS_COOKIE_NAME}=${userA.accessToken}`,
        `${REFRESH_COOKIE_NAME}=${userB.refreshToken}`,
      ]);

    expect(res.status).toBe(204);
    const userBStored = await refreshTokenModel.find(pool, hashRefreshToken(userB.refreshToken));
    expect(userBStored?.revokedAt).toBeNull();
  });
});
