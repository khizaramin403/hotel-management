import type { ErrorEvent } from "@sentry/nextjs";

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

/** Scrubs cookies, authorization headers, passwords, and non-ID user PII from web Sentry events. */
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

/** Builds Sentry.init options for web runtimes, returning null when the DSN is empty. */
export function buildWebSentryOptions(params: {
  dsn?: string;
  release?: string;
  environment?: string;
}) {
  const dsn = params.dsn?.trim();
  if (!dsn) {
    return null;
  }

  const release = params.release?.trim();
  const environment = params.environment?.trim() || process.env.NODE_ENV || "development";

  return {
    dsn,
    environment,
    ...(release ? { release } : {}),
    beforeSend(event: ErrorEvent): ErrorEvent {
      return scrubSentryEvent(event as unknown as Record<string, unknown>) as unknown as ErrorEvent;
    },
  };
}
