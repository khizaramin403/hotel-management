import crypto from "node:crypto";
import { createLogger } from "@hotel/service-kit";
import { ERROR_CODE, type Role } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { buildIceServers } from "../services/iceServers";

const TEST_ACCESS_SECRET = "ice-servers-test-access-secret-123";
const TEST_TURN_SECRET = "ice-servers-test-turn-secret-456";

function signTestAccessJwt(options: { id: number; role: Role; name: string }): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: options.id,
      role: options.role,
      name: options.name,
      email: `user-${options.id}@example.com`,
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

describe("GET /api/v1/chat/ice-servers", () => {
  const logger = createLogger("chat-ice-test", { level: "silent", pretty: false });
  const app = createApp({
    db: {} as Pool,
    allowedOrigins: "http://localhost:3000,http://localhost:8080",
    logger,
    jwtAccessSecret: TEST_ACCESS_SECRET,
    iceServersConfig: {
      turnSecret: TEST_TURN_SECRET,
      stunUrl: "stun:localhost:3478",
      turnUrl: "turn:localhost:3478",
      ttlSeconds: 3600,
    },
  });

  it("returns 401 UNAUTHENTICATED when no access_token cookie is present", async () => {
    const res = await request(app).get("/api/v1/chat/ice-servers");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.UNAUTHENTICATED,
        message: "Authentication required",
      },
    });
  });

  it("returns STUN and TURN servers with valid time-limited HMAC credentials for logged-in users", async () => {
    const guestToken = signTestAccessJwt({ id: 4201, role: "guest", name: "Guest User" });
    const beforeSec = Math.floor(Date.now() / 1000);

    const res = await request(app)
      .get("/api/v1/chat/ice-servers")
      .set("Cookie", `access_token=${guestToken}`);

    const afterSec = Math.floor(Date.now() / 1000);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data.iceServers)).toBe(true);
    expect(res.body.data.iceServers).toHaveLength(2);

    const [stunEntry, turnEntry] = res.body.data.iceServers as Array<{
      urls: string | string[];
      username?: string;
      credential?: string;
    }>;

    expect(stunEntry).toEqual({ urls: "stun:localhost:3478" });
    expect(turnEntry?.urls).toEqual(["turn:localhost:3478", "turn:localhost:3478?transport=tcp"]);
    expect(typeof turnEntry?.username).toBe("string");
    expect(typeof turnEntry?.credential).toBe("string");

    const [expiryStr, userIdStr] = (turnEntry?.username ?? "").split(":");
    const expiry = Number(expiryStr);
    expect(userIdStr).toBe("4201");
    expect(expiry).toBeGreaterThanOrEqual(beforeSec + 3600);
    expect(expiry).toBeLessThanOrEqual(afterSec + 3600);

    const expectedHmac = crypto
      .createHmac("sha1", TEST_TURN_SECRET)
      .update(turnEntry?.username ?? "")
      .digest("base64");
    expect(turnEntry?.credential).toBe(expectedHmac);
  });

  it("builds deterministic HMAC credentials via buildIceServers", () => {
    const servers = buildIceServers(77, {
      turnSecret: "fixed-secret",
      stunUrl: "stun:turn.hotel.local:3478",
      turnUrl: "turn:turn.hotel.local:3478",
      ttlSeconds: 600,
      nowSeconds: 1_700_000_000,
    });

    expect(servers[0]).toEqual({ urls: "stun:turn.hotel.local:3478" });
    expect(servers[1]).toEqual({
      urls: ["turn:turn.hotel.local:3478", "turn:turn.hotel.local:3478?transport=tcp"],
      username: "1700000600:77",
      credential: crypto
        .createHmac("sha1", "fixed-secret")
        .update("1700000600:77")
        .digest("base64"),
    });
  });
});
