import { createLogger } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import request from "supertest";
import { createApp } from "../app";
import { shouldEnableDocs } from "../config/env";
import { buildAuthOpenApiSpec } from "./openapi";

describe("OpenAPI docs (/docs)", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalEnableDocs = process.env.ENABLE_DOCS;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalEnableDocs === undefined) {
      delete process.env.ENABLE_DOCS;
    } else {
      process.env.ENABLE_DOCS = originalEnableDocs;
    }
  });

  it("serves Swagger UI HTML with status 200 at /docs in development", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.ENABLE_DOCS;

    const app = createApp({
      logger: createLogger("auth-docs-dev", { level: "silent", pretty: false }),
    });

    const docsRes = await request(app).get("/docs");
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers["content-type"]).toContain("text/html");
    expect(docsRes.text).toContain("swagger-ui");

    const specRes = await request(app).get("/docs/openapi.json");
    expect(specRes.status).toBe(200);
    expect(specRes.body.openapi).toBe("3.0.3");
    expect(specRes.body.components.securitySchemes.cookieAuth).toEqual(
      expect.objectContaining({
        type: "apiKey",
        in: "cookie",
        name: "access_token",
      }),
    );
    expect(specRes.body.components.schemas.ErrorResponse).toBeDefined();
    expect(Object.keys(specRes.body.paths)).toEqual(
      expect.arrayContaining([
        "/auth/register",
        "/auth/login",
        "/auth/refresh",
        "/auth/logout",
        "/auth/me",
        "/auth/staff",
        "/auth/staff/{id}",
      ]),
    );
  });

  it("disables /docs in production unless ENABLE_DOCS=true", async () => {
    expect(shouldEnableDocs(undefined, "development")).toBe(true);
    expect(shouldEnableDocs(undefined, "production")).toBe(false);
    expect(shouldEnableDocs("false", "production")).toBe(false);
    expect(shouldEnableDocs("true", "production")).toBe(true);

    process.env.NODE_ENV = "production";
    delete process.env.ENABLE_DOCS;
    const prodDisabledApp = createApp({
      logger: createLogger("auth-docs-prod-off", { level: "silent", pretty: false }),
    });

    const disabledRes = await request(prodDisabledApp).get("/docs");
    expect(disabledRes.status).toBe(404);
    expect(disabledRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    process.env.ENABLE_DOCS = "true";
    const prodEnabledApp = createApp({
      logger: createLogger("auth-docs-prod-on", { level: "silent", pretty: false }),
    });

    const enabledRes = await request(prodEnabledApp).get("/docs");
    expect(enabledRes.status).toBe(200);
  });

  it("builds schemas from @hotel/shared Zod definitions", () => {
    const spec = buildAuthOpenApiSpec() as {
      components: {
        schemas: {
          RegisterRequest: { properties: Record<string, unknown>; required: string[] };
          ErrorResponse: { properties: Record<string, unknown> };
        };
      };
    };

    expect(spec.components.schemas.RegisterRequest.required).toEqual([
      "name",
      "email",
      "password",
    ]);
    expect(spec.components.schemas.ErrorResponse.properties).toHaveProperty("error");
  });
});
