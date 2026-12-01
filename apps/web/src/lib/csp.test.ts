import { describe, expect, it } from "vitest";
import { buildWebCspHeader, getWebSecurityHeaders } from "./csp";

describe("web CSP and security headers", () => {
  it("omits unsafe-eval in production and enforces core restrictive directives", () => {
    const csp = buildWebCspHeader({ nodeEnv: "production" });

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("media-src 'self' blob:");
  });

  it("allows unsafe-eval in non-production for Next.js dev tooling", () => {
    const csp = buildWebCspHeader({ nodeEnv: "development" });
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'");
  });

  it("includes configured S3, Socket, API, and Sentry origins without duplicates or invalid URLs", () => {
    const csp = buildWebCspHeader({
      nodeEnv: "production",
      s3Endpoint: "https://cdn.example.com/bucket",
      imageBaseUrl: "https://cdn.example.com/images",
      socketUrl: "https://ws.example.com/chat",
      apiUrl: "https://api.example.com/api/v1",
      sentryDsn: "https://public@o123.ingest.sentry.io/456",
    });

    expect(csp).toContain("img-src 'self' data: blob: http://localhost:9000 https://*.amazonaws.com https://cdn.example.com");
    expect(csp).toContain(
      "connect-src 'self' ws: wss: http://localhost:8080 http://localhost:9000 https://*.amazonaws.com https://cdn.example.com https://ws.example.com https://api.example.com https://o123.ingest.sentry.io",
    );

    const invalidCsp = buildWebCspHeader({
      nodeEnv: "production",
      s3Endpoint: "not-a-valid-url",
    });
    expect(invalidCsp).not.toContain("not-a-valid-url");
  });

  it("returns expected security headers list including Content-Security-Policy", () => {
    const headers = getWebSecurityHeaders({ nodeEnv: "production" });
    const byKey = new Map(headers.map((entry) => [entry.key, entry.value]));

    expect(byKey.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(byKey.get("X-Content-Type-Options")).toBe("nosniff");
    expect(byKey.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(byKey.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(byKey.get("Permissions-Policy")).toBe("camera=(), geolocation=(), microphone=(self)");
  });
});
