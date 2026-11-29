import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import { ERROR_CODE, type Role, type User } from "@hotel/shared";
import argon2 from "argon2";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { refreshTokenModel } from "../models/refreshTokenModel";
import { userModel } from "../models/userModel";
import {
  ACCESS_COOKIE_NAME,
  createTokenService,
  REFRESH_COOKIE_NAME,
} from "../services/tokenService";

const TEST_ACCESS_SECRET = "staff-test-access-secret-123456";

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

  throw new Error("DATABASE_URL is required to run auth-service staff tests");
}

function makeTestEmail(tag: string): string {
  return `stafftest-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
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

describe("Admin staff endpoints (/api/v1/auth/staff)", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;
  const tokenService = createTokenService({
    accessSecret: TEST_ACCESS_SECRET,
    accessTtl: "15m",
    isProduction: false,
  });

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "auth");
    const logger = createLogger("auth-service-staff-test", { level: "silent", pretty: false });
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
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'stafftest-%@example.com'");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'stafftest-%@example.com'");
    await pool.end();
  });

  async function createUserWithToken(
    role: Role,
    tag: string,
  ): Promise<{ user: User; token: string }> {
    const passwordHash = await argon2.hash("Password1");
    const user = await userModel.create(pool, {
      name: `${role} user`,
      email: makeTestEmail(tag),
      passwordHash,
      role,
    });
    const token = tokenService.signAccess(user);
    return { user, token };
  }

  it("rejects unauthenticated requests with 401 UNAUTHENTICATED", async () => {
    const getRes = await request(app).get("/api/v1/auth/staff");
    expect(getRes.status).toBe(401);
    expect(getRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const postRes = await request(app)
      .post("/api/v1/auth/staff")
      .send({
        name: "Staff Member",
        email: makeTestEmail("unauth"),
        password: "Password1",
      });
    expect(postRes.status).toBe(401);

    const delRes = await request(app).delete("/api/v1/auth/staff/1");
    expect(delRes.status).toBe(401);
  });

  it("rejects guest and staff callers with 403 FORBIDDEN", async () => {
    const { token: guestToken } = await createUserWithToken("guest", "guest-actor");
    const { user: staffTarget, token: staffToken } = await createUserWithToken(
      "staff",
      "staff-actor",
    );

    for (const actorToken of [guestToken, staffToken]) {
      const getRes = await request(app)
        .get("/api/v1/auth/staff")
        .set("Cookie", `${ACCESS_COOKIE_NAME}=${actorToken}`);
      expect(getRes.status).toBe(403);
      expect(getRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

      const postRes = await request(app)
        .post("/api/v1/auth/staff")
        .set("Cookie", `${ACCESS_COOKIE_NAME}=${actorToken}`)
        .send({
          name: "New Staff",
          email: makeTestEmail("forbidden"),
          password: "Password1",
        });
      expect(postRes.status).toBe(403);
      expect(postRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

      const delRes = await request(app)
        .delete(`/api/v1/auth/staff/${staffTarget.id}`)
        .set("Cookie", `${ACCESS_COOKIE_NAME}=${actorToken}`);
      expect(delRes.status).toBe(403);
      expect(delRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }
  });

  it("allows admin to create, list with pagination meta, and delete staff while revoking refresh tokens", async () => {
    const { token: adminToken } = await createUserWithToken("admin", "admin-actor");

    const staffEmailA = makeTestEmail("s1").toUpperCase();
    const createResA = await request(app)
      .post("/api/v1/auth/staff")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`)
      .send({
        name: "  Reception A  ",
        email: staffEmailA,
        password: "Password1",
      });

    expect(createResA.status).toBe(201);
    expect(createResA.body).toEqual({
      success: true,
      data: {
        user: {
          id: expect.any(Number),
          name: "Reception A",
          email: staffEmailA.toLowerCase(),
          role: "staff",
          createdAt: expect.any(String),
        },
      },
    });
    expect(JSON.stringify(createResA.body)).not.toContain("password");

    const createResB = await request(app)
      .post("/api/v1/auth/staff")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`)
      .send({
        name: "Reception B",
        email: makeTestEmail("s2"),
        password: "Password1",
      });
    expect(createResB.status).toBe(201);

    const listRes = await request(app)
      .get("/api/v1/auth/staff?page=1&limit=2")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.success).toBe(true);
    expect(Array.isArray(listRes.body.data)).toBe(true);
    expect(listRes.body.data).toHaveLength(2);
    for (const item of listRes.body.data as User[]) {
      expect(item.role).toBe("staff");
      expect("passwordHash" in item).toBe(false);
    }
    expect(listRes.body.meta).toEqual({
      page: 1,
      limit: 2,
      total: expect.any(Number),
      totalPages: expect.any(Number),
    });
    expect(listRes.body.meta.total).toBeGreaterThanOrEqual(2);

    // Log the staff user in to create a refresh token, then delete the staff user.
    const staffId = createResA.body.data.user.id as number;
    const staffLoginRes = await request(app).post("/api/v1/auth/login").send({
      email: staffEmailA.toLowerCase(),
      password: "Password1",
    });
    expect(staffLoginRes.status).toBe(200);
    const staffCookies = extractSetCookieMap(staffLoginRes.headers["set-cookie"]);
    const staffRefreshToken = extractCookieValue(staffCookies[REFRESH_COOKIE_NAME] ?? "");

    const revokeAllSpy = jest.spyOn(refreshTokenModel, "revokeAllForUser");
    const delRes = await request(app)
      .delete(`/api/v1/auth/staff/${staffId}`)
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);

    expect(delRes.status).toBe(204);
    expect(delRes.text).toBe("");
    expect(revokeAllSpy).toHaveBeenCalledWith(expect.anything(), staffId);
    expect(await userModel.findById(pool, staffId)).toBeNull();

    const refreshAfterDelete = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `${REFRESH_COOKIE_NAME}=${staffRefreshToken}`);
    expect(refreshAfterDelete.status).toBe(401);
  });

  it("returns 409 EMAIL_TAKEN when creating staff with an existing email", async () => {
    const { user: existing, token: adminToken } = await createUserWithToken("admin", "dup-admin");

    const res = await request(app)
      .post("/api/v1/auth/staff")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`)
      .send({
        name: "Duplicate Staff",
        email: existing.email.toUpperCase(),
        password: "Password1",
      });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.EMAIL_TAKEN,
        message: "Email is already registered",
      },
    });
  });

  it("returns 422 VALIDATION_ERROR on invalid staff payload, query limit > 50, or invalid id param", async () => {
    const { token: adminToken } = await createUserWithToken("admin", "val-admin");

    const bodyRes = await request(app)
      .post("/api/v1/auth/staff")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`)
      .send({
        name: "X",
        email: "bad-email",
        password: "weak",
      });
    expect(bodyRes.status).toBe(422);
    expect(bodyRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(bodyRes.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "name" }),
        expect.objectContaining({ field: "email" }),
        expect.objectContaining({ field: "password" }),
      ]),
    );

    const queryRes = await request(app)
      .get("/api/v1/auth/staff?page=0&limit=51")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(queryRes.status).toBe(422);
    expect(queryRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const paramRes = await request(app)
      .delete("/api/v1/auth/staff/not-a-number")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(paramRes.status).toBe(422);
    expect(paramRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(paramRes.body.error.details[0]?.field).toBe("id");
  });

  it("returns 403 FORBIDDEN when deleting an admin or guest and 404 NOT_FOUND for unknown id", async () => {
    const { user: adminUser, token: adminToken } = await createUserWithToken("admin", "del-admin");
    const { user: guestUser } = await createUserWithToken("guest", "del-guest");

    const delAdminRes = await request(app)
      .delete(`/api/v1/auth/staff/${adminUser.id}`)
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(delAdminRes.status).toBe(403);
    expect(delAdminRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    expect(await userModel.findById(pool, adminUser.id)).not.toBeNull();

    const delGuestRes = await request(app)
      .delete(`/api/v1/auth/staff/${guestUser.id}`)
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(delGuestRes.status).toBe(403);
    expect(delGuestRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    expect(await userModel.findById(pool, guestUser.id)).not.toBeNull();

    const notFoundRes = await request(app)
      .delete("/api/v1/auth/staff/999999999")
      .set("Cookie", `${ACCESS_COOKIE_NAME}=${adminToken}`);
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);
  });
});
