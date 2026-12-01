import type { ErrorEvent } from "@sentry/nextjs";
import { describe, expect, it } from "vitest";
import { buildWebSentryOptions, scrubSentryEvent } from "./sentry";

describe("web Sentry config and scrubbing", () => {
  it("returns null when DSN is empty", () => {
    expect(buildWebSentryOptions({ dsn: "" })).toBeNull();
    expect(buildWebSentryOptions({ dsn: "   " })).toBeNull();
    expect(buildWebSentryOptions({})).toBeNull();
  });

  it("configures release, environment, sendDefaultPii=false, and event scrubbing when DSN is set", () => {
    const opts = buildWebSentryOptions({
      dsn: "https://public@example.ingest.sentry.io/2",
      release: "abc1234",
      environment: "production",
    });

    expect(opts).not.toBeNull();
    expect(opts?.dsn).toBe("https://public@example.ingest.sentry.io/2");
    expect(opts?.release).toBe("abc1234");
    expect(opts?.environment).toBe("production");

    const scrubbed = opts!.beforeSend({
      request: {
        cookies: { access_token: "jwt" },
        headers: {
          authorization: "Bearer jwt",
          cookie: "access_token=jwt",
          accept: "application/json",
        },
        data: {
          password: "secret",
          token: "tok",
        },
      },
      user: {
        id: 7,
        email: "user@example.com",
      },
    } as unknown as ErrorEvent);

    const req = scrubbed.request as Record<string, unknown>;
    const headers = req.headers as Record<string, unknown>;
    const data = req.data as Record<string, unknown>;
    expect(req.cookies).toBe("[REDACTED]");
    expect(headers.authorization).toBe("[REDACTED]");
    expect(headers.cookie).toBe("[REDACTED]");
    expect(headers.accept).toBe("application/json");
    expect(data.password).toBe("[REDACTED]");
    expect(data.token).toBe("[REDACTED]");
    expect(scrubbed.user).toEqual({ id: 7 });
  });

  it("scrubSentryEvent handles objects without request or user", () => {
    const event = scrubSentryEvent({ message: "boom", extra: { secret: "x", count: 1 } });
    expect(event.extra).toEqual({ secret: "[REDACTED]", count: 1 });
  });
});
