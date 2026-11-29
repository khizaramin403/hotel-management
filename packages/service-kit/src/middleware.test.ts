import { ERROR_CODE } from "@hotel/shared";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { z } from "zod";
import {
  authenticate,
  authorize,
  createErrorHandler,
  createLogger,
  internalOnly,
  originCheck,
  validate,
} from "./index";

const TEST_JWT_SECRET = "test-access-secret-123456";
const TEST_INTERNAL_KEY = "test-internal-key-secret";

function buildSilentErrorHandler() {
  const logger = createLogger("test-middleware", { level: "silent", pretty: false });
  return createErrorHandler({ logger });
}

describe("validate middleware", () => {
  const app = express();
  app.use(express.json());

  const bodySchema = z.object({
    email: z.string().trim().email(),
    guests: z.number().int().min(1),
  });
  const querySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(12),
  });
  const paramsSchema = z.object({
    id: z.coerce.number().int().positive(),
  });

  app.post("/items", validate(bodySchema, "body"), (req, res) => {
    res.json({ body: req.body });
  });
  app.get("/items", validate(querySchema, "query"), (req, res) => {
    res.json({ query: req.query });
  });
  app.get("/items/:id", validate(paramsSchema, "params"), (req, res) => {
    res.json({ id: req.params.id });
  });
  app.use(buildSilentErrorHandler());

  it("passes valid body, query, and params with parsed values", async () => {
    const bodyRes = await request(app)
      .post("/items")
      .send({ email: "  guest@example.com  ", guests: 2 });
    expect(bodyRes.status).toBe(200);
    expect(bodyRes.body).toEqual({
      body: { email: "guest@example.com", guests: 2 },
    });

    const queryRes = await request(app).get("/items?page=3&limit=20");
    expect(queryRes.status).toBe(200);
    expect(queryRes.body).toEqual({
      query: { page: 3, limit: 20 },
    });

    const paramsRes = await request(app).get("/items/42");
    expect(paramsRes.status).toBe(200);
    expect(paramsRes.body).toEqual({ id: 42 });
  });

  it("returns 422 VALIDATION_ERROR with details on invalid body, query, or params", async () => {
    const bodyRes = await request(app).post("/items").send({ email: "not-an-email", guests: 0 });
    expect(bodyRes.status).toBe(422);
    expect(bodyRes.body.success).toBe(false);
    expect(bodyRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(bodyRes.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "email" }),
        expect.objectContaining({ field: "guests" }),
      ]),
    );

    const queryRes = await request(app).get("/items?page=0&limit=999");
    expect(queryRes.status).toBe(422);
    expect(queryRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const paramsRes = await request(app).get("/items/abc");
    expect(paramsRes.status).toBe(422);
    expect(paramsRes.body.error.details[0]?.field).toBe("id");
  });
});

describe("authenticate and authorize middlewares", () => {
  const originalSecret = process.env.JWT_ACCESS_SECRET;

  beforeEach(() => {
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
  });

  afterAll(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_ACCESS_SECRET;
    } else {
      process.env.JWT_ACCESS_SECRET = originalSecret;
    }
  });

  function buildAuthApp() {
    const app = express();
    app.get("/me", authenticate, (req, res) => {
      res.json({ user: req.user });
    });
    app.get("/admin", authenticate, authorize("admin"), (req, res) => {
      res.json({ ok: true, role: req.user?.role });
    });
    app.get("/staff", authenticate, authorize("staff", "admin"), (_req, res) => {
      res.json({ ok: true });
    });
    app.get("/unprotected-authorize", authorize("admin"), (_req, res) => {
      res.json({ ok: true });
    });
    app.use(buildSilentErrorHandler());
    return app;
  }

  it("sets req.user for a valid access_token cookie", async () => {
    const app = buildAuthApp();
    const token = jwt.sign(
      { id: 7, role: "guest", name: "Test Guest", email: "guest@example.com" },
      TEST_JWT_SECRET,
      { expiresIn: "15m" },
    );

    const res = await request(app).get("/me").set("Cookie", `access_token=${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: {
        id: 7,
        role: "guest",
        name: "Test Guest",
        email: "guest@example.com",
      },
    });
  });

  it("rejects missing, expired, and invalid-signature access tokens", async () => {
    const app = buildAuthApp();

    const missingRes = await request(app).get("/me");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const expiredToken = jwt.sign(
      { id: 7, role: "guest", name: "Test Guest", email: "guest@example.com" },
      TEST_JWT_SECRET,
      { expiresIn: -10 },
    );
    const expiredRes = await request(app).get("/me").set("Cookie", `access_token=${expiredToken}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe(ERROR_CODE.TOKEN_EXPIRED);

    const wrongSecretToken = jwt.sign(
      { id: 7, role: "guest", name: "Test Guest", email: "guest@example.com" },
      "wrong-secret",
      { expiresIn: "15m" },
    );
    const badSigRes = await request(app)
      .get("/me")
      .set("Cookie", `access_token=${wrongSecretToken}`);
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);
  });

  it("enforces roles in authorize", async () => {
    const app = buildAuthApp();
    const guestToken = jwt.sign(
      { id: 1, role: "guest", name: "Guest", email: "guest@example.com" },
      TEST_JWT_SECRET,
    );
    const staffToken = jwt.sign(
      { id: 2, role: "staff", name: "Staff", email: "staff@example.com" },
      TEST_JWT_SECRET,
    );
    const adminToken = jwt.sign(
      { id: 3, role: "admin", name: "Admin", email: "admin@example.com" },
      TEST_JWT_SECRET,
    );

    const unauthRes = await request(app).get("/unprotected-authorize");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const guestOnAdmin = await request(app)
      .get("/admin")
      .set("Cookie", `access_token=${guestToken}`);
    expect(guestOnAdmin.status).toBe(403);
    expect(guestOnAdmin.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const staffOnAdmin = await request(app)
      .get("/admin")
      .set("Cookie", `access_token=${staffToken}`);
    expect(staffOnAdmin.status).toBe(403);

    const staffOnStaff = await request(app)
      .get("/staff")
      .set("Cookie", `access_token=${staffToken}`);
    expect(staffOnStaff.status).toBe(200);

    const adminOnAdmin = await request(app)
      .get("/admin")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminOnAdmin.status).toBe(200);
    expect(adminOnAdmin.body).toEqual({ ok: true, role: "admin" });
  });
});

describe("originCheck and internalOnly middlewares", () => {
  const originalOrigins = process.env.ALLOWED_ORIGINS;
  const originalInternalKey = process.env.INTERNAL_KEY;

  beforeEach(() => {
    process.env.ALLOWED_ORIGINS = "http://localhost:3000,http://localhost:8080";
    process.env.INTERNAL_KEY = TEST_INTERNAL_KEY;
  });

  afterAll(() => {
    if (originalOrigins === undefined) {
      delete process.env.ALLOWED_ORIGINS;
    } else {
      process.env.ALLOWED_ORIGINS = originalOrigins;
    }
    if (originalInternalKey === undefined) {
      delete process.env.INTERNAL_KEY;
    } else {
      process.env.INTERNAL_KEY = originalInternalKey;
    }
  });

  it("checks Origin on POST/PUT/PATCH/DELETE while allowing safe methods and missing Origin", async () => {
    const app = express();
    app.use(originCheck);
    app.get("/test", (_req, res) => res.json({ ok: true }));
    app.post("/test", (_req, res) => res.json({ ok: true }));
    app.patch("/test", (_req, res) => res.json({ ok: true }));
    app.delete("/test", (_req, res) => res.json({ ok: true }));
    app.use(buildSilentErrorHandler());

    const getBadOrigin = await request(app).get("/test").set("Origin", "https://evil.example");
    expect(getBadOrigin.status).toBe(200);

    const postNoOrigin = await request(app).post("/test");
    expect(postNoOrigin.status).toBe(200);

    const postAllowed = await request(app).post("/test").set("Origin", "http://localhost:3000");
    expect(postAllowed.status).toBe(200);

    const patchBadOrigin = await request(app).patch("/test").set("Origin", "https://evil.example");
    expect(patchBadOrigin.status).toBe(403);
    expect(patchBadOrigin.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const deleteBadOrigin = await request(app).delete("/test").set("Origin", "null");
    expect(deleteBadOrigin.status).toBe(403);
  });

  it("blocks requests without a matching x-internal-key", async () => {
    const app = express();
    app.get("/internal/env", internalOnly, (_req, res) => res.json({ source: "env" }));
    app.get("/internal/explicit", internalOnly("explicit-key"), (_req, res) =>
      res.json({ source: "explicit" }),
    );
    app.use(buildSilentErrorHandler());

    const missingRes = await request(app).get("/internal/env");
    expect(missingRes.status).toBe(403);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const wrongLengthRes = await request(app).get("/internal/env").set("x-internal-key", "short");
    expect(wrongLengthRes.status).toBe(403);

    const wrongSameLengthRes = await request(app)
      .get("/internal/env")
      .set("x-internal-key", "x".repeat(TEST_INTERNAL_KEY.length));
    expect(wrongSameLengthRes.status).toBe(403);

    const validEnvRes = await request(app)
      .get("/internal/env")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(validEnvRes.status).toBe(200);
    expect(validEnvRes.body).toEqual({ source: "env" });

    const validExplicitRes = await request(app)
      .get("/internal/explicit")
      .set("x-internal-key", "explicit-key");
    expect(validExplicitRes.status).toBe(200);
    expect(validExplicitRes.body).toEqual({ source: "explicit" });
  });
});
