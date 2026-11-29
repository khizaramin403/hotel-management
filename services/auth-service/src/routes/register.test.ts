import fs from "node:fs";
import path from "node:path";
import { ConflictError, createLogger, createPool } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import argon2 from "argon2";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import type { DbExecutor } from "../models/types";
import { userModel } from "../models/userModel";
import { createAuthService } from "../services/authService";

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

  throw new Error("DATABASE_URL is required to run auth-service registration tests");
}

function makeTestEmail(tag: string): string {
  return `regtest-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

describe("POST /api/v1/auth/register", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "auth");
    const logger = createLogger("auth-service-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
    });
  });

  afterEach(async () => {
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'regtest-%@example.com'");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM auth.users WHERE email LIKE 'regtest-%@example.com'");
    await pool.end();
  });

  it("registers a new guest, lowercases email, hashes password with argon2, and omits password fields", async () => {
    const rawEmail = makeTestEmail("Success").toUpperCase();
    const expectedEmail = rawEmail.toLowerCase();

    const res = await request(app)
      .post("/api/v1/auth/register")
      .send({
        name: "  Jane Doe  ",
        email: `  ${rawEmail}  `,
        password: "Password1",
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user).toEqual({
      id: expect.any(Number),
      name: "Jane Doe",
      email: expectedEmail,
      role: "guest",
      createdAt: expect.any(String),
    });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("password");
    expect(serialized).not.toContain("passwordHash");
    expect(serialized).not.toContain("password_hash");
    expect(serialized).not.toContain("$argon2");

    const stored = await userModel.findByEmail(pool, expectedEmail);
    expect(stored).not.toBeNull();
    expect(stored?.email).toBe(expectedEmail);
    expect(stored?.passwordHash.startsWith("$argon2")).toBe(true);
    expect(await argon2.verify(stored?.passwordHash ?? "", "Password1")).toBe(true);
  });

  it("returns 409 EMAIL_TAKEN for duplicate email regardless of casing", async () => {
    const email = makeTestEmail("dup");

    const first = await request(app).post("/api/v1/auth/register").send({
      name: "First User",
      email,
      password: "Password1",
    });
    expect(first.status).toBe(201);

    const second = await request(app).post("/api/v1/auth/register").send({
      name: "Second User",
      email: email.toUpperCase(),
      password: "Password2",
    });

    expect(second.status).toBe(409);
    expect(second.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.EMAIL_TAKEN,
        message: "Email is already registered",
      },
    });
  });

  it("handles concurrent duplicate registrations cleanly with 201 and 409 EMAIL_TAKEN", async () => {
    const email = makeTestEmail("race");

    const [resA, resB] = await Promise.all([
      request(app).post("/api/v1/auth/register").send({
        name: "Race User A",
        email,
        password: "Password1",
      }),
      request(app).post("/api/v1/auth/register").send({
        name: "Race User B",
        email: email.toUpperCase(),
        password: "Password1",
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const conflictBody = resA.status === 409 ? resA.body : resB.body;
    expect(conflictBody.error.code).toBe(ERROR_CODE.EMAIL_TAKEN);
  });

  it("maps Postgres 23505 unique-violation race to 409 EMAIL_TAKEN in authService", async () => {
    const fakeDb = {} as DbExecutor;
    const service = createAuthService(fakeDb, {
      findByEmail: async () => null,
      create: async () => {
        throw Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
        });
      },
    });

    await expect(
      service.register({
        name: "Race User",
        email: "race-unit@example.com",
        password: "Password1",
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: ERROR_CODE.EMAIL_TAKEN,
      }),
    );

    await expect(
      service.register({
        name: "Race User",
        email: "race-unit@example.com",
        password: "Password1",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns 422 VALIDATION_ERROR with field details for invalid body", async () => {
    const res = await request(app).post("/api/v1/auth/register").send({
      name: "A",
      email: "invalid-email",
      password: "short",
    });

    expect(res.status).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "name" }),
        expect.objectContaining({ field: "email" }),
        expect.objectContaining({ field: "password" }),
      ]),
    );
  });

  it("enforces password rules (>= 8 chars, at least one letter and one number, <= 128 chars)", async () => {
    const invalidPasswords = [
      "Pass1", // too short
      "OnlyLettersHere", // missing number
      "1234567890", // missing letter
      `${"a".repeat(125)}1234`, // > 128 chars
    ];

    for (const password of invalidPasswords) {
      const res = await request(app)
        .post("/api/v1/auth/register")
        .send({
          name: "Valid Name",
          email: makeTestEmail("pw"),
          password,
        });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
      expect(res.body.error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: "password" })]),
      );
    }
  });
});
