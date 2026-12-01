import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

describe("GET /api/dev/sentry-test", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("throws a test error outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await expect(GET()).rejects.toThrow("Sentry web test error (dev only)");
  });

  it("returns 404 in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const res = await GET();
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      success: false,
      error: { code: "NOT_FOUND", message: "Not found" },
    });
  });
});
