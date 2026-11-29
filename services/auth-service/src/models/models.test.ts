import fs from "node:fs";
import path from "node:path";
import { createPool } from "@hotel/service-kit";
import type { Pool, PoolClient } from "pg";
import { refreshTokenModel } from "./refreshTokenModel";
import { userModel } from "./userModel";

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

  throw new Error("DATABASE_URL is required to run auth-service model tests");
}

describe("userModel and refreshTokenModel (transactional dev DB)", () => {
  let pool: Pool;
  let client: PoolClient | undefined;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "auth");
  });

  beforeEach(async () => {
    const conn = await pool.connect();
    try {
      await conn.query("BEGIN");
      client = conn;
    } catch (err) {
      conn.release();
      throw err;
    }
  });

  afterEach(async () => {
    if (!client) {
      return;
    }
    const activeClient = client;
    client = undefined;
    try {
      await activeClient.query("ROLLBACK");
    } finally {
      activeClient.release();
    }
  });

  function getClient(): PoolClient {
    if (!client) {
      throw new Error("Transaction client is not initialized");
    }
    return client;
  }

  afterAll(async () => {
    await pool.end();
  });

  it("creates, finds by id, and finds by email case-insensitively without leaking passwordHash on public queries", async () => {
    const tx = getClient();
    const created = await userModel.create(tx, {
      name: "Alice Guest",
      email: "Alice.Test@Example.COM",
      passwordHash: "hashed-pw-1",
    });

    expect(created.id).toBeGreaterThan(0);
    expect(created.email).toBe("alice.test@example.com");
    expect(created.role).toBe("guest");
    expect("passwordHash" in created).toBe(false);

    const byId = await userModel.findById(tx, created.id);
    expect(byId).toEqual(created);

    const byEmail = await userModel.findByEmail(tx, "ALICE.TEST@example.com");
    expect(byEmail).not.toBeNull();
    expect(byEmail?.id).toBe(created.id);
    expect(byEmail?.passwordHash).toBe("hashed-pw-1");

    expect(await userModel.findById(tx, 999_999_999)).toBeNull();
    expect(await userModel.findByEmail(tx, "nobody-tx@example.com")).toBeNull();
  });

  it("enforces unique lower(email) index", async () => {
    const tx = getClient();
    await userModel.create(tx, {
      name: "First User",
      email: "unique-tx@example.com",
      passwordHash: "hash-1",
    });

    await expect(
      userModel.create(tx, {
        name: "Second User",
        email: "UNIQUE-TX@EXAMPLE.COM",
        passwordHash: "hash-2",
      }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("enforces role check constraint", async () => {
    const tx = getClient();
    await expect(
      tx.query(
        `INSERT INTO auth.users (name, email, password_hash, role) VALUES ($1, $2, $3, $4)`,
        ["Bad Role", "badrole-tx@example.com", "hash-3", "superadmin"],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("lists users by role with pagination metadata", async () => {
    const tx = getClient();
    const baseStaffResult = await userModel.listByRole(tx, "staff", 1, 50);
    const initialTotal = baseStaffResult.meta.total;

    const s1 = await userModel.create(tx, {
      name: "Staff One",
      email: "staff1-tx@example.com",
      passwordHash: "h1",
      role: "staff",
    });
    const s2 = await userModel.create(tx, {
      name: "Staff Two",
      email: "staff2-tx@example.com",
      passwordHash: "h2",
      role: "staff",
    });
    const s3 = await userModel.create(tx, {
      name: "Staff Three",
      email: "staff3-tx@example.com",
      passwordHash: "h3",
      role: "staff",
    });

    const page1 = await userModel.listByRole(tx, "staff", 1, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]?.id).toBe(s3.id);
    expect(page1.items[1]?.id).toBe(s2.id);
    expect(page1.meta.page).toBe(1);
    expect(page1.meta.limit).toBe(2);
    expect(page1.meta.total).toBe(initialTotal + 3);
    expect(page1.meta.totalPages).toBe(Math.ceil((initialTotal + 3) / 2));
    expect("passwordHash" in (page1.items[0] ?? {})).toBe(false);

    const page2 = await userModel.listByRole(tx, "staff", 2, 2);
    expect(page2.items.some((item) => item.id === s1.id)).toBe(true);
  });

  it("creates, finds, revokes, revokes all for user, and cascades on user delete", async () => {
    const tx = getClient();
    const userA = await userModel.create(tx, {
      name: "Token User A",
      email: "token-a-tx@example.com",
      passwordHash: "hash-a",
    });
    const userB = await userModel.create(tx, {
      name: "Token User B",
      email: "token-b-tx@example.com",
      passwordHash: "hash-b",
    });

    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const tokenA1 = await refreshTokenModel.create(tx, {
      userId: userA.id,
      tokenHash: "sha256-token-a1",
      expiresAt: futureDate,
    });
    const tokenA2 = await refreshTokenModel.create(tx, {
      userId: userA.id,
      tokenHash: "sha256-token-a2",
      expiresAt: futureDate,
    });
    await refreshTokenModel.create(tx, {
      userId: userA.id,
      tokenHash: "sha256-token-a3",
      expiresAt: futureDate,
    });
    await refreshTokenModel.create(tx, {
      userId: userB.id,
      tokenHash: "sha256-token-b1",
      expiresAt: futureDate,
    });

    const found = await refreshTokenModel.find(tx, "sha256-token-a1");
    expect(found).not.toBeNull();
    expect(found?.id).toBe(tokenA1.id);
    expect(found?.revokedAt).toBeNull();

    expect(await refreshTokenModel.revoke(tx, "sha256-token-a1")).toBe(true);
    expect(await refreshTokenModel.revoke(tx, "sha256-token-a1")).toBe(false);
    expect(await refreshTokenModel.revoke(tx, tokenA2.id)).toBe(true);
    expect(await refreshTokenModel.revoke(tx, tokenA2.id)).toBe(false);

    const afterRevoke = await refreshTokenModel.find(tx, "sha256-token-a1");
    expect(afterRevoke?.revokedAt).toBeInstanceOf(Date);

    const revokedCount = await refreshTokenModel.revokeAllForUser(tx, userA.id);
    expect(revokedCount).toBe(1);

    const tokenB1 = await refreshTokenModel.find(tx, "sha256-token-b1");
    expect(tokenB1?.revokedAt).toBeNull();

    expect(await userModel.delete(tx, userB.id)).toBe(true);
    expect(await userModel.delete(tx, userB.id)).toBe(false);
    expect(await refreshTokenModel.find(tx, "sha256-token-b1")).toBeNull();
  });

  it("rolls back rows inserted in previous tests", async () => {
    const tx = getClient();
    await userModel.create(tx, {
      name: "Sentinel",
      email: "sentinel-rollback@example.com",
      passwordHash: "hash",
    });
    expect(await userModel.findByEmail(tx, "sentinel-rollback@example.com")).not.toBeNull();
  });

  it("confirms sentinel row from previous test was rolled back", async () => {
    const tx = getClient();
    expect(await userModel.findByEmail(tx, "sentinel-rollback@example.com")).toBeNull();
  });
});
