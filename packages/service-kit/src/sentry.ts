import { execSync } from "node:child_process";
import * as Sentry from "@sentry/node";
import { setErrorReporter } from "./errorHandler";

export interface SentryClientLike {
  init: typeof Sentry.init;
  withScope: typeof Sentry.withScope;
  captureException: typeof Sentry.captureException;
  close: typeof Sentry.close;
}

export interface InitSentryOptions {
  serviceName: string;
  dsn?: string;
  environment?: string;
  release?: string;
  sentryClient?: SentryClientLike;
}

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-internal-key",
]);

const SENSITIVE_FIELD_KEYS = new Set([
  "password",
  "passwordhash",
  "newpassword",
  "currentpassword",
  "token",
  "accesstoken",
  "refreshtoken",
  "authorization",
  "cookie",
  "cookies",
  "secret",
]);

const REDACTED = "[REDACTED]";

let sentryInitialized = false;
let activeSentryClient: SentryClientLike = Sentry;
let cachedGitSha: string | null | undefined;

/** Resolves the release tag from env (`SENTRY_RELEASE`/`GIT_SHA`) or `git rev-parse --short HEAD`. */
export function resolveGitRelease(): string | undefined {
  const fromEnv = process.env.SENTRY_RELEASE?.trim() || process.env.GIT_SHA?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  if (cachedGitSha === undefined) {
    try {
      const sha = execSync("git rev-parse --short HEAD", {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      cachedGitSha = sha.length > 0 ? sha : null;
    } catch {
      cachedGitSha = null;
    }
  }

  return cachedGitSha ?? undefined;
}

function scrubValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, seen, depth + 1));
  }

  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(input)) {
    if (SENSITIVE_FIELD_KEYS.has(key.toLowerCase())) {
      output[key] = REDACTED;
    } else {
      output[key] = scrubValue(entry, seen, depth + 1);
    }
  }
  return output;
}

/** Scrubs cookies, authorization headers, passwords, and non-ID user PII from a Sentry event. */
export function scrubSentryEvent<T extends Record<string, unknown>>(event: T): T {
  const clone = { ...event } as Record<string, unknown>;

  if (clone.request && typeof clone.request === "object") {
    const req = { ...(clone.request as Record<string, unknown>) };
    if ("cookies" in req && req.cookies !== undefined) {
      req.cookies = REDACTED;
    }
    if (req.headers && typeof req.headers === "object") {
      const cleanedHeaders: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(req.headers as Record<string, unknown>)) {
        cleanedHeaders[k] = SENSITIVE_HEADER_KEYS.has(k.toLowerCase()) ? REDACTED : v;
      }
      req.headers = cleanedHeaders;
    }
    if ("data" in req && req.data !== undefined) {
      req.data = scrubValue(req.data);
    }
    clone.request = req;
  }

  if (clone.user && typeof clone.user === "object") {
    const user = clone.user as Record<string, unknown>;
    clone.user = user.id !== undefined ? { id: user.id } : undefined;
  }

  if (clone.extra && typeof clone.extra === "object") {
    clone.extra = scrubValue(clone.extra);
  }

  if (clone.contexts && typeof clone.contexts === "object") {
    clone.contexts = scrubValue(clone.contexts);
  }

  return clone as T;
}

/** Initializes Sentry for a backend service when `SENTRY_DSN` is non-empty; no-ops otherwise. */
export function initSentry(options: InitSentryOptions): boolean {
  const client = options.sentryClient ?? Sentry;
  const dsn = (options.dsn ?? process.env.SENTRY_DSN ?? "").trim();
  if (!dsn) {
    sentryInitialized = false;
    return false;
  }

  const environment = options.environment ?? process.env.NODE_ENV ?? "development";
  const release = options.release ?? resolveGitRelease();

  activeSentryClient = client;
  client.init({
    dsn,
    environment,
    ...(release ? { release } : {}),
    beforeSend(event) {
      return scrubSentryEvent(event as unknown as Record<string, unknown>) as unknown as typeof event;
    },
  });

  sentryInitialized = true;

  setErrorReporter((err, ctx) => {
    client.withScope((scope) => {
      scope.setTag("service", options.serviceName);
      if (ctx.requestId) {
        scope.setTag("requestId", ctx.requestId);
      }
      scope.setTag("code", ctx.code);
      scope.setContext("http", {
        method: ctx.method,
        path: ctx.path,
        statusCode: ctx.statusCode,
      });
      client.captureException(err);
    });
  });

  return true;
}

/** Captures an exception with Sentry if initialized (safe no-op when disabled). */
export function captureException(
  err: unknown,
  context: { serviceName?: string; requestId?: string; extra?: Record<string, unknown> } = {},
): void {
  if (!sentryInitialized) {
    return;
  }
  activeSentryClient.withScope((scope) => {
    if (context.serviceName) {
      scope.setTag("service", context.serviceName);
    }
    if (context.requestId) {
      scope.setTag("requestId", context.requestId);
    }
    if (context.extra) {
      scope.setExtras(scrubValue(context.extra) as Record<string, unknown>);
    }
    activeSentryClient.captureException(err);
  });
}

/** Flushes and closes the Sentry SDK client if initialized. */
export async function closeSentry(timeoutMs = 2_000): Promise<void> {
  if (!sentryInitialized) {
    return;
  }
  const client = activeSentryClient;
  sentryInitialized = false;
  activeSentryClient = Sentry;
  setErrorReporter(null);
  await client.close(timeoutMs).catch(() => {});
}

export function isSentryEnabled(): boolean {
  return sentryInitialized;
}
