import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLogger } from "@hotel/service-kit";
import { ERROR_CODE, type Role } from "@hotel/shared";
import type { QueryResult, QueryResultRow } from "pg";
import request from "supertest";
import { createApp } from "../app";
import type { DbExecutor } from "../models/types";
import { createPushService, type PushTransport } from "../services/pushService";
import { generateAndWriteVapidKeys } from "../services/vapid";

const TEST_ACCESS_SECRET = "notification-push-test-secret-123";
const TEST_VAPID_PUBLIC_KEY = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8";
const TEST_VAPID_PRIVATE_KEY = "test-vapid-private-key-placeholder";

function signTestAccessJwt(options: {
  id: number;
  role: Role;
  name: string;
  email?: string;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: options.id,
      role: options.role,
      name: options.name,
      email: options.email ?? `user-${options.id}@example.com`,
      iat: nowSec,
      exp: nowSec + 900,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

interface StoredRow extends QueryResultRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: Date;
}

function createInMemoryPushDb(): {
  db: DbExecutor;
  rows: StoredRow[];
} {
  const rows: StoredRow[] = [];
  let nextId = 1;

  const db: DbExecutor = {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      params: unknown[] = [],
    ): Promise<QueryResult<R>> {
      if (text.includes("INSERT INTO notifications.push_subscriptions")) {
        const [userId, endpoint, p256dh, auth] = params as [number, string, string, string];
        const existing = rows.find((row) => row.endpoint === endpoint);
        if (existing) {
          existing.user_id = userId;
          existing.p256dh = p256dh;
          existing.auth = auth;
          return { rows: [existing as unknown as R], rowCount: 1 } as QueryResult<R>;
        }
        const inserted: StoredRow = {
          id: nextId++,
          user_id: userId,
          endpoint,
          p256dh,
          auth,
          created_at: new Date(),
        };
        rows.push(inserted);
        return { rows: [inserted as unknown as R], rowCount: 1 } as QueryResult<R>;
      }

      if (text.includes("DELETE FROM notifications.push_subscriptions")) {
        if (text.includes("WHERE user_id = $1 AND endpoint = $2")) {
          const [userId, endpoint] = params as [number, string];
          const index = rows.findIndex((row) => row.user_id === userId && row.endpoint === endpoint);
          if (index === -1) {
            return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
          }
          const [deleted] = rows.splice(index, 1);
          return {
            rows: [{ id: deleted!.id } as unknown as R],
            rowCount: 1,
          } as QueryResult<R>;
        }

        if (text.includes("WHERE endpoint = $1")) {
          const [endpoint] = params as [string];
          const index = rows.findIndex((row) => row.endpoint === endpoint);
          if (index === -1) {
            return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
          }
          const [deleted] = rows.splice(index, 1);
          return {
            rows: [{ id: deleted!.id } as unknown as R],
            rowCount: 1,
          } as QueryResult<R>;
        }
      }

      if (text.includes("SELECT") && text.includes("FROM notifications.push_subscriptions")) {
        const [userId] = params as [number];
        const matching = rows.filter((row) => row.user_id === userId);
        return { rows: matching as unknown as R[], rowCount: matching.length } as QueryResult<R>;
      }

      throw new Error(`Unexpected query in in-memory push DB: ${text}`);
    },
  };

  return { db, rows };
}

describe("Web Push REST endpoints", () => {
  const logger = createLogger("notification-push-test", { level: "silent", pretty: false });

  function setupTestApp() {
    const { db, rows } = createInMemoryPushDb();
    const app = createApp({
      db,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      vapidConfig: {
        publicKey: TEST_VAPID_PUBLIC_KEY,
        privateKey: TEST_VAPID_PRIVATE_KEY,
        subject: "mailto:noreply@hotel.local",
      },
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
    });
    return { app, db, rows };
  }

  it("requires authentication on all push endpoints", async () => {
    const { app } = setupTestApp();

    const keyRes = await request(app).get("/api/v1/notifications/push/public-key");
    expect(keyRes.status).toBe(401);
    expect(keyRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const subRes = await request(app)
      .post("/api/v1/notifications/push/subscribe")
      .set("Origin", "http://localhost:3000")
      .send({
        endpoint: "https://push.example.com/sub-1",
        keys: { p256dh: "key-1", auth: "auth-1" },
      });
    expect(subRes.status).toBe(401);

    const unsubRes = await request(app)
      .delete("/api/v1/notifications/push/subscribe")
      .set("Origin", "http://localhost:3000")
      .send({ endpoint: "https://push.example.com/sub-1" });
    expect(unsubRes.status).toBe(401);
  });

  it("blocks state-changing push requests from disallowed Origin", async () => {
    const { app } = setupTestApp();
    const guestJwt = signTestAccessJwt({ id: 10, role: "guest", name: "Guest" });

    const res = await request(app)
      .post("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${guestJwt}`)
      .set("Origin", "https://evil.example.com")
      .send({
        endpoint: "https://push.example.com/sub-1",
        keys: { p256dh: "key-1", auth: "auth-1" },
      });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
  });

  it("validates subscribe and unsubscribe payloads with 422 VALIDATION_ERROR", async () => {
    const { app } = setupTestApp();
    const guestJwt = signTestAccessJwt({ id: 10, role: "guest", name: "Guest" });

    const invalidSubRes = await request(app)
      .post("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${guestJwt}`)
      .set("Origin", "http://localhost:3000")
      .send({
        endpoint: "not-a-valid-url",
        keys: { p256dh: "", auth: "auth-1" },
      });
    expect(invalidSubRes.status).toBe(422);
    expect(invalidSubRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const invalidUnsubRes = await request(app)
      .delete("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${guestJwt}`)
      .set("Origin", "http://localhost:3000")
      .send({ endpoint: "not-a-url" });
    expect(invalidUnsubRes.status).toBe(422);
    expect(invalidUnsubRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("returns publicKey, subscribes/upserts, and unsubscribes with user ownership checks", async () => {
    const { app, rows } = setupTestApp();
    const guestJwt = signTestAccessJwt({ id: 10, role: "guest", name: "Sara" });
    const otherJwt = signTestAccessJwt({ id: 20, role: "guest", name: "Omar" });

    const keyRes = await request(app)
      .get("/api/v1/notifications/push/public-key")
      .set("Cookie", `access_token=${guestJwt}`);
    expect(keyRes.status).toBe(200);
    expect(keyRes.body).toEqual({
      success: true,
      data: { publicKey: TEST_VAPID_PUBLIC_KEY },
    });

    const subRes = await request(app)
      .post("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${guestJwt}`)
      .set("Origin", "http://localhost:3000")
      .send({
        endpoint: "https://push.example.com/sub-sara",
        keys: { p256dh: "p256dh-1", auth: "auth-1" },
      });
    expect(subRes.status).toBe(201);
    expect(subRes.body.success).toBe(true);
    expect(subRes.body.data.subscribed).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(10);

    // Ownership check: user 20 cannot delete user 10's subscription endpoint
    const otherUnsubRes = await request(app)
      .delete("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${otherJwt}`)
      .set("Origin", "http://localhost:3000")
      .send({ endpoint: "https://push.example.com/sub-sara" });
    expect(otherUnsubRes.status).toBe(204);
    expect(rows).toHaveLength(1);

    // Owner deletes their own subscription
    const ownerUnsubRes = await request(app)
      .delete("/api/v1/notifications/push/subscribe")
      .set("Cookie", `access_token=${guestJwt}`)
      .set("Origin", "http://localhost:3000")
      .send({ endpoint: "https://push.example.com/sub-sara" });
    expect(ownerUnsubRes.status).toBe(204);
    expect(rows).toHaveLength(0);
  });
});

describe("pushService expired subscription cleanup & vapid key script", () => {
  const logger = createLogger("push-cleanup-test", { level: "silent", pretty: false });

  it("deletes subscriptions returning 404 or 410 while keeping active ones", async () => {
    const { db, rows } = createInMemoryPushDb();

    const transport: PushTransport = {
      sendNotification: jest.fn(async (subscription) => {
        if (subscription.endpoint.endsWith("/expired-410")) {
          throw Object.assign(new Error("Gone"), { statusCode: 410 });
        }
        if (subscription.endpoint.endsWith("/missing-404")) {
          throw Object.assign(new Error("Not Found"), { statusCode: 404 });
        }
        return { statusCode: 201 };
      }),
    };

    const service = createPushService({ db, transport, logger });

    await service.subscribe(7, {
      endpoint: "https://push.example.com/expired-410",
      keys: { p256dh: "k1", auth: "a1" },
    });
    await service.subscribe(7, {
      endpoint: "https://push.example.com/missing-404",
      keys: { p256dh: "k2", auth: "a2" },
    });
    await service.subscribe(7, {
      endpoint: "https://push.example.com/active-sub",
      keys: { p256dh: "k3", auth: "a3" },
    });

    expect(rows).toHaveLength(3);

    const summary = await service.sendPushToUser(7, {
      title: "Booking confirmed - Grand Hotel",
      body: "Booking BK-101 is confirmed.",
      url: "/my-bookings",
      tag: "booking-101",
    });

    expect(summary.attempted).toBe(3);
    expect(summary.sent).toBe(1);
    expect(summary.removed).toBe(2);
    expect(summary.failed).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.endpoint).toBe("https://push.example.com/active-sub");
  });

  it("writes VAPID keys into target .env without leaking private keys", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vapid-test-"));
    const tempEnv = path.join(tempDir, ".env");
    fs.writeFileSync(tempEnv, "NODE_ENV=development\nVAPID_PUBLIC_KEY=\n", "utf8");

    try {
      const result = generateAndWriteVapidKeys({
        envPath: tempEnv,
        generateKeys: () => ({
          publicKey: "fake-public-key-value",
          privateKey: "fake-private-key-value",
        }),
      });

      expect(result.envPath).toBe(tempEnv);
      expect(Object.keys(result)).toEqual(["envPath"]);

      const written = fs.readFileSync(tempEnv, "utf8");
      expect(written).toContain("NODE_ENV=development");
      expect(written).toContain("VAPID_PUBLIC_KEY=fake-public-key-value");
      expect(written).toContain("VAPID_PRIVATE_KEY=fake-private-key-value");
      expect(written).toContain("VAPID_SUBJECT=mailto:noreply@hotel.local");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
