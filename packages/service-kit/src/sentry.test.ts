import {
  closeSentry,
  initSentry,
  isSentryEnabled,
  resolveGitRelease,
  scrubSentryEvent,
  type SentryClientLike,
} from "./sentry";

describe("service-kit Sentry integration", () => {
  const prevDsn = process.env.SENTRY_DSN;
  const prevRelease = process.env.SENTRY_RELEASE;
  const prevSha = process.env.GIT_SHA;

  afterEach(async () => {
    await closeSentry(100);
    if (prevDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = prevDsn;
    if (prevRelease === undefined) delete process.env.SENTRY_RELEASE;
    else process.env.SENTRY_RELEASE = prevRelease;
    if (prevSha === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = prevSha;
  });

  it("stays disabled when SENTRY_DSN is empty or unset", () => {
    process.env.SENTRY_DSN = "";
    const initMock = jest.fn();
    const fakeClient: SentryClientLike = {
      init: initMock as unknown as SentryClientLike["init"],
      withScope: jest.fn() as unknown as SentryClientLike["withScope"],
      captureException: jest.fn() as unknown as SentryClientLike["captureException"],
      close: jest.fn().mockResolvedValue(true) as unknown as SentryClientLike["close"],
    };

    const enabled = initSentry({ serviceName: "auth-service", sentryClient: fakeClient });
    expect(enabled).toBe(false);
    expect(isSentryEnabled()).toBe(false);
    expect(initMock).not.toHaveBeenCalled();
  });

  it("initializes Sentry with git release tag when DSN is provided", () => {
    delete process.env.SENTRY_RELEASE;
    delete process.env.GIT_SHA;
    const initMock = jest.fn();
    const fakeClient: SentryClientLike = {
      init: initMock as unknown as SentryClientLike["init"],
      withScope: jest.fn() as unknown as SentryClientLike["withScope"],
      captureException: jest.fn() as unknown as SentryClientLike["captureException"],
      close: jest.fn().mockResolvedValue(true) as unknown as SentryClientLike["close"],
    };

    const enabled = initSentry({
      serviceName: "booking-service",
      dsn: "https://public@example.ingest.sentry.io/1",
      environment: "production",
      sentryClient: fakeClient,
    });

    expect(enabled).toBe(true);
    expect(isSentryEnabled()).toBe(true);
    expect(initMock).toHaveBeenCalledTimes(1);
    const config = initMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(config.dsn).toBe("https://public@example.ingest.sentry.io/1");
    expect(config.environment).toBe("production");
    expect(typeof config.beforeSend).toBe("function");
    const gitRelease = resolveGitRelease();
    if (gitRelease) {
      expect(config.release).toBe(gitRelease);
    }
  });

  it("scrubs cookies, authorization headers, passwords, and non-ID user PII", () => {
    const scrubbed = scrubSentryEvent({
      request: {
        cookies: { access_token: "jwt" },
        headers: {
          authorization: "Bearer secret",
          Cookie: "refresh_token=xyz",
          "x-internal-key": "internal-secret",
          "x-request-id": "req-1",
        },
        data: {
          email: "guest@example.com",
          password: "my-password",
          nested: { refreshToken: "ref-123" },
        },
      },
      user: {
        id: 42,
        email: "guest@example.com",
        username: "guest",
        ip_address: "203.0.113.10",
      },
      extra: {
        cookie: "secret-cookie",
        bookingId: 10,
      },
    });

    expect(scrubbed.request.cookies).toBe("[REDACTED]");
    expect(scrubbed.request.headers.authorization).toBe("[REDACTED]");
    expect(scrubbed.request.headers.Cookie).toBe("[REDACTED]");
    expect(scrubbed.request.headers["x-internal-key"]).toBe("[REDACTED]");
    expect(scrubbed.request.headers["x-request-id"]).toBe("req-1");
    expect(scrubbed.request.data.password).toBe("[REDACTED]");
    expect(scrubbed.request.data.nested.refreshToken).toBe("[REDACTED]");
    expect(scrubbed.user).toEqual({ id: 42 });
    expect(scrubbed.extra).toEqual({ cookie: "[REDACTED]", bookingId: 10 });
  });
});
