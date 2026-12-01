import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import { ERROR_CODE, type Role } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";

const TEST_ACCESS_SECRET = "chat-route-test-access-secret-123";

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

  throw new Error("DATABASE_URL is required to run chat-service route tests");
}

function signTestAccessJwt(
  options: {
    id?: number;
    role?: Role;
    name?: string;
    email?: string;
    expiresInSeconds?: number;
  } = {},
): string {
  const role = options.role ?? "guest";
  const id = options.id ?? 95001;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + (options.expiresInSeconds ?? 900);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id,
      role,
      name: options.name ?? "Test Guest",
      email: options.email ?? `guest-${id}@example.com`,
      iat: nowSec,
      exp,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

// Unique guest IDs per test run to avoid cross-test contamination
let guestIdCounter = 97000 + Math.floor(Math.random() * 1000);
function nextGuestId(): number {
  return guestIdCounter++;
}

describe("chat-service REST endpoints", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    const databaseUrl = loadDatabaseUrlFromRootEnv();
    const logger = createLogger("chat-service-test", { level: "silent", pretty: false });
    pool = createPool({ connectionString: databaseUrl, schema: "chat", logger });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  // ---------------------------------------------------------------------------
  // POST /api/v1/chat/conversations
  // ---------------------------------------------------------------------------
  describe("POST /api/v1/chat/conversations", () => {
    it("returns 401 when no token", async () => {
      const res = await request(app).post("/api/v1/chat/conversations").send({});
      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
    });

    it("returns 403 when staff tries to create a conversation", async () => {
      const token = signTestAccessJwt({ role: "staff", id: 50001 });
      const res = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    });

    it("returns 403 when admin tries to create a conversation", async () => {
      const token = signTestAccessJwt({ role: "admin", id: 50002 });
      const res = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    });

    it("creates a new conversation for a guest (201)", async () => {
      const guestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId, name: "Ahmed Test" });

      const res = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.guestId).toBe(guestId);
      expect(res.body.data.guestName).toBe("Ahmed Test");
      expect(res.body.data.status).toBe("open");
      expect(res.body.data.unreadCount).toBe(0);
      expect(res.body.data.lastMessage).toBeNull();

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });

    it("returns existing open conversation with 200 (idempotent)", async () => {
      const guestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId, name: "Sara Test" });

      // First call
      const res1 = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      expect(res1.status).toBe(201);
      const id1 = res1.body.data.id as number;

      // Second call — same guest, same open conversation
      const res2 = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      expect(res2.status).toBe(200);
      expect(res2.body.data.id).toBe(id1);

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/v1/chat/conversations
  // ---------------------------------------------------------------------------
  describe("GET /api/v1/chat/conversations", () => {
    it("returns 401 when no token", async () => {
      const res = await request(app).get("/api/v1/chat/conversations");
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
    });

    it("returns 422 VALIDATION_ERROR for invalid page or limit query params", async () => {
      const guestToken = signTestAccessJwt({ role: "guest", id: 50009 });

      const overLimit = await request(app)
        .get("/api/v1/chat/conversations?limit=51")
        .set("Cookie", `access_token=${guestToken}`);
      expect(overLimit.status).toBe(422);
      expect(overLimit.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

      const zeroPage = await request(app)
        .get("/api/v1/chat/conversations?page=0")
        .set("Cookie", `access_token=${guestToken}`);
      expect(zeroPage.status).toBe(422);
      expect(zeroPage.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    });

    it("returns guest's own conversations only", async () => {
      const guestId = nextGuestId();
      const otherGuestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId });
      const otherToken = signTestAccessJwt({ role: "guest", id: otherGuestId });

      // Create conversations for both guests
      await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${otherToken}`)
        .send({});

      const res = await request(app)
        .get("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const items = res.body.data as Array<{ guestId: number }>;
      // All items belong to the requesting guest
      for (const item of items) {
        expect(item.guestId).toBe(guestId);
      }

      // Cleanup
      await pool.query(
        "DELETE FROM chat.conversations WHERE guest_id = ANY($1::int[])",
        [[guestId, otherGuestId]],
      );
    });

    it("returns all open conversations for staff", async () => {
      const guestId = nextGuestId();
      const guestToken = signTestAccessJwt({ role: "guest", id: guestId });
      const staffToken = signTestAccessJwt({ role: "staff", id: 60001 });

      await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${guestToken}`)
        .send({});

      const res = await request(app)
        .get("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${staffToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
      // meta should be present
      expect(res.body.meta).toBeDefined();
      expect(typeof res.body.meta.total).toBe("number");

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });

    it("returns all open conversations for admin", async () => {
      const adminToken = signTestAccessJwt({ role: "admin", id: 70001 });
      const res = await request(app)
        .get("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
    });

    it("returns pagination meta", async () => {
      const guestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId });

      await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});

      const res = await request(app)
        .get("/api/v1/chat/conversations?page=1&limit=10")
        .set("Cookie", `access_token=${token}`);

      expect(res.status).toBe(200);
      expect(res.body.meta.page).toBe(1);
      expect(res.body.meta.limit).toBe(10);

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/v1/chat/conversations/:id/messages
  // ---------------------------------------------------------------------------
  describe("GET /api/v1/chat/conversations/:id/messages", () => {
    it("returns 401 when no token", async () => {
      const res = await request(app).get("/api/v1/chat/conversations/1/messages");
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
    });

    it("returns 404 for non-existent conversation", async () => {
      const token = signTestAccessJwt({ role: "staff", id: 60002 });
      const res = await request(app)
        .get("/api/v1/chat/conversations/999999999/messages")
        .set("Cookie", `access_token=${token}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe(ERROR_CODE.NOT_FOUND);
    });

    it("returns 422 for invalid id param", async () => {
      const token = signTestAccessJwt({ role: "staff", id: 60003 });
      const res = await request(app)
        .get("/api/v1/chat/conversations/abc/messages")
        .set("Cookie", `access_token=${token}`);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    });

    it("returns 403 when guest tries to read another guest's conversation", async () => {
      const ownerGuestId = nextGuestId();
      const otherGuestId = nextGuestId();
      const ownerToken = signTestAccessJwt({ role: "guest", id: ownerGuestId });
      const otherToken = signTestAccessJwt({ role: "guest", id: otherGuestId });

      // Create conversation for ownerGuest
      const createRes = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${ownerToken}`)
        .send({});
      const convId = createRes.body.data.id as number;

      // Other guest tries to read it
      const res = await request(app)
        .get(`/api/v1/chat/conversations/${convId}/messages`)
        .set("Cookie", `access_token=${otherToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

      // Cleanup
      await pool.query(
        "DELETE FROM chat.conversations WHERE guest_id = ANY($1::int[])",
        [[ownerGuestId, otherGuestId]],
      );
    });

    it("returns messages for a guest's own conversation (empty list when no messages)", async () => {
      const guestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId });

      const createRes = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      const convId = createRes.body.data.id as number;

      const res = await request(app)
        .get(`/api/v1/chat/conversations/${convId}/messages`)
        .set("Cookie", `access_token=${token}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta.nextCursor).toBeNull();

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });

    it("allows staff to read any conversation's messages", async () => {
      const guestId = nextGuestId();
      const guestToken = signTestAccessJwt({ role: "guest", id: guestId });
      const staffToken = signTestAccessJwt({ role: "staff", id: 60004 });

      const createRes = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${guestToken}`)
        .send({});
      const convId = createRes.body.data.id as number;

      const res = await request(app)
        .get(`/api/v1/chat/conversations/${convId}/messages`)
        .set("Cookie", `access_token=${staffToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });

    it("supports cursor pagination query parameter", async () => {
      const guestId = nextGuestId();
      const token = signTestAccessJwt({ role: "guest", id: guestId });

      const createRes = await request(app)
        .post("/api/v1/chat/conversations")
        .set("Cookie", `access_token=${token}`)
        .send({});
      const convId = createRes.body.data.id as number;

      // Insert a few messages directly for pagination test
      await pool.query(
        `INSERT INTO chat.messages (conversation_id, sender_id, sender_role, text)
         SELECT $1, $2, 'guest', 'msg ' || gs
         FROM generate_series(1, 5) gs`,
        [convId, guestId],
      );

      const res = await request(app)
        .get(`/api/v1/chat/conversations/${convId}/messages?limit=3`)
        .set("Cookie", `access_token=${token}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(3);
      // nextCursor should be set when limit == returned count
      expect(res.body.meta.nextCursor).not.toBeNull();

      // Use cursor for next page
      const cursor = res.body.meta.nextCursor as number;
      const res2 = await request(app)
        .get(`/api/v1/chat/conversations/${convId}/messages?limit=3&cursor=${cursor}`)
        .set("Cookie", `access_token=${token}`);

      expect(res2.status).toBe(200);
      expect(res2.body.data.length).toBeLessThanOrEqual(3);
      // All ids should be < cursor
      for (const msg of res2.body.data as Array<{ id: number }>) {
        expect(msg.id).toBeLessThan(cursor);
      }

      // Cleanup
      await pool.query("DELETE FROM chat.conversations WHERE guest_id = $1", [guestId]);
    });
  });
});
