import {
  createStaffSchema,
  errorResponseSchema,
  idParamSchema,
  loginSchema,
  paginationMetaSchema,
  registerSchema,
  staffQuerySchema,
  userSchema,
} from "@hotel/shared";
import { z } from "zod";

type JsonSchemaObject = Record<string, unknown>;

function toOpenApiSchema(schema: z.ZodType): JsonSchemaObject {
  return z.toJSONSchema(schema, { target: "openapi-3.0" }) as JsonSchemaObject;
}

function errorResponseRef(description: string): JsonSchemaObject {
  return {
    description,
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/ErrorResponse" },
      },
    },
  };
}

function userEnvelopeResponse(description: string, withSetCookie = false): JsonSchemaObject {
  return {
    description,
    ...(withSetCookie
      ? {
          headers: {
            "Set-Cookie": {
              description: "Sets httpOnly access_token and refresh_token cookies.",
              schema: { type: "string" },
            },
          },
        }
      : {}),
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/UserEnvelope" },
      },
    },
  };
}

/** Generates the OpenAPI 3.0 specification for `auth-service` from `@hotel/shared` Zod schemas. */
export function buildAuthOpenApiSpec(): JsonSchemaObject {
  const staffQueryJson = toOpenApiSchema(staffQuerySchema) as {
    properties?: Record<string, JsonSchemaObject>;
  };
  const idParamJson = toOpenApiSchema(idParamSchema) as {
    properties?: Record<string, JsonSchemaObject>;
  };

  return {
    openapi: "3.0.3",
    info: {
      title: "Hotel Booking Platform - Auth Service",
      version: "1.0.0",
      description: "Authentication, token refresh, and admin staff management endpoints.",
    },
    servers: [
      { url: "/api/v1", description: "Current origin via gateway or service" },
      { url: "http://localhost:8080/api/v1", description: "Local dev gateway" },
    ],
    tags: [
      { name: "Auth", description: "Guest, staff, and admin authentication" },
      { name: "Staff", description: "Admin staff management" },
    ],
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "access_token",
          description: "15-minute JWT access token in an httpOnly SameSite=Lax cookie.",
        },
        refreshCookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "refresh_token",
          description:
            "7-day opaque refresh token in an httpOnly SameSite=Lax cookie scoped to /api/v1/auth.",
        },
      },
      schemas: {
        User: toOpenApiSchema(userSchema),
        RegisterRequest: toOpenApiSchema(registerSchema),
        LoginRequest: toOpenApiSchema(loginSchema),
        CreateStaffRequest: toOpenApiSchema(createStaffSchema),
        PaginationMeta: toOpenApiSchema(paginationMetaSchema),
        ErrorResponse: toOpenApiSchema(errorResponseSchema),
        UserEnvelope: {
          type: "object",
          required: ["success", "data"],
          additionalProperties: false,
          properties: {
            success: { type: "boolean", enum: [true] },
            data: {
              type: "object",
              required: ["user"],
              additionalProperties: false,
              properties: {
                user: { $ref: "#/components/schemas/User" },
              },
            },
          },
        },
        StaffListEnvelope: {
          type: "object",
          required: ["success", "data", "meta"],
          additionalProperties: false,
          properties: {
            success: { type: "boolean", enum: [true] },
            data: {
              type: "array",
              items: { $ref: "#/components/schemas/User" },
            },
            meta: { $ref: "#/components/schemas/PaginationMeta" },
          },
        },
      },
    },
    paths: {
      "/auth/register": {
        post: {
          tags: ["Auth"],
          summary: "Register a guest account",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/RegisterRequest" },
              },
            },
          },
          responses: {
            "201": userEnvelopeResponse("Guest account created"),
            "409": errorResponseRef("Email is already registered (EMAIL_TAKEN)"),
            "422": errorResponseRef("Validation failed (VALIDATION_ERROR)"),
            "429": errorResponseRef("Too many registration requests (RATE_LIMITED)"),
          },
        },
      },
      "/auth/login": {
        post: {
          tags: ["Auth"],
          summary: "Authenticate with email and password",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/LoginRequest" },
              },
            },
          },
          responses: {
            "200": userEnvelopeResponse("Authenticated user with auth cookies", true),
            "401": errorResponseRef("Invalid email or password (UNAUTHENTICATED)"),
            "422": errorResponseRef("Validation failed (VALIDATION_ERROR)"),
            "429": errorResponseRef("Too many login attempts (RATE_LIMITED)"),
          },
        },
      },
      "/auth/refresh": {
        post: {
          tags: ["Auth"],
          summary: "Rotate refresh token and issue new auth cookies",
          security: [{ refreshCookieAuth: [] }],
          responses: {
            "200": userEnvelopeResponse("Tokens rotated and user returned", true),
            "401": errorResponseRef("Missing, expired, invalid, or reused refresh token"),
            "429": errorResponseRef("Too many refresh requests (RATE_LIMITED)"),
          },
        },
      },
      "/auth/logout": {
        post: {
          tags: ["Auth"],
          summary: "Revoke refresh token and clear auth cookies",
          security: [{ cookieAuth: [] }],
          responses: {
            "204": { description: "Logged out and auth cookies cleared" },
            "401": errorResponseRef("Unauthenticated or expired access token (TOKEN_EXPIRED)"),
            "429": errorResponseRef("Too many requests (RATE_LIMITED)"),
          },
        },
      },
      "/auth/me": {
        get: {
          tags: ["Auth"],
          summary: "Get the currently authenticated user",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": userEnvelopeResponse("Authenticated user profile"),
            "401": errorResponseRef("Unauthenticated or expired access token (TOKEN_EXPIRED)"),
            "429": errorResponseRef("Too many requests (RATE_LIMITED)"),
          },
        },
      },
      "/auth/staff": {
        get: {
          tags: ["Staff"],
          summary: "List staff accounts (admin only)",
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: "page",
              in: "query",
              required: false,
              schema: staffQueryJson.properties?.page ?? { type: "integer", minimum: 1, default: 1 },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: staffQueryJson.properties?.limit ?? {
                type: "integer",
                minimum: 1,
                maximum: 50,
                default: 10,
              },
            },
          ],
          responses: {
            "200": {
              description: "Paginated list of staff users",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/StaffListEnvelope" },
                },
              },
            },
            "401": errorResponseRef("Unauthenticated"),
            "403": errorResponseRef("Forbidden (requires admin role)"),
            "422": errorResponseRef("Invalid query parameters (VALIDATION_ERROR)"),
            "429": errorResponseRef("Too many requests (RATE_LIMITED)"),
          },
        },
        post: {
          tags: ["Staff"],
          summary: "Create a staff account (admin only)",
          security: [{ cookieAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateStaffRequest" },
              },
            },
          },
          responses: {
            "201": userEnvelopeResponse("Staff account created"),
            "401": errorResponseRef("Unauthenticated"),
            "403": errorResponseRef("Forbidden (requires admin role)"),
            "409": errorResponseRef("Email is already registered (EMAIL_TAKEN)"),
            "422": errorResponseRef("Validation failed (VALIDATION_ERROR)"),
            "429": errorResponseRef("Too many requests (RATE_LIMITED)"),
          },
        },
      },
      "/auth/staff/{id}": {
        delete: {
          tags: ["Staff"],
          summary: "Delete a staff account and revoke its refresh tokens (admin only)",
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: idParamJson.properties?.id ?? { type: "integer", minimum: 1 },
            },
          ],
          responses: {
            "204": { description: "Staff account deleted" },
            "401": errorResponseRef("Unauthenticated"),
            "403": errorResponseRef("Forbidden (requires admin role; target must be staff)"),
            "404": errorResponseRef("Staff account not found (NOT_FOUND)"),
            "422": errorResponseRef("Invalid id parameter (VALIDATION_ERROR)"),
            "429": errorResponseRef("Too many requests (RATE_LIMITED)"),
          },
        },
      },
    },
  };
}
