import fs from "node:fs";
import path from "node:path";
import { getDefaultLogLevel, parseEnv } from "@hotel/service-kit";
import { z } from "zod";

export const notificationEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  NOTIFICATION_SERVICE_PORT: z.coerce.number().int().min(1).max(65535).default(3005),
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  JWT_ACCESS_SECRET: z.string().min(1).optional(),
  SMTP_HOST: z.string().min(1).default("localhost"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.string().min(1).default("noreply@hotel.local"),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().min(1).default("mailto:noreply@hotel.local"),
  ALLOWED_ORIGINS: z.string().min(1).default("http://localhost:3000,http://localhost:8080"),
  TRUST_PROXY: z.string().optional(),
  LOG_LEVEL: z.string().min(1).optional(),
});

export type TrustProxySetting = number | string | boolean;

export type NotificationEnv = Omit<z.infer<typeof notificationEnvSchema>, "LOG_LEVEL"> & {
  LOG_LEVEL: string;
  port: number;
  trustProxy: TrustProxySetting;
};

/** Parses `TRUST_PROXY` env setting, defaulting to `1` in production and `false` otherwise. */
export function parseTrustProxy(
  rawValue: string | undefined,
  nodeEnv = "development",
): TrustProxySetting {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return nodeEnv === "production" ? 1 : false;
  }

  if (trimmed === "false" || trimmed === "0") {
    return false;
  }
  if (trimmed === "true") {
    return true;
  }

  const parsedNumber = Number(trimmed);
  if (Number.isInteger(parsedNumber) && parsedNumber > 0) {
    return parsedNumber;
  }

  return trimmed;
}

function findRootEnvPath(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, ".env");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/** Loads variables from the nearest `.env` file without overwriting existing process environment values. */
export function loadRootEnv(startDir: string = process.cwd()): boolean {
  if (process.env.NODE_ENV === "test") {
    return false;
  }

  const envPath = findRootEnvPath(startDir);
  if (!envPath) {
    return false;
  }

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  return true;
}

/** Validates and returns the notification-service environment configuration. */
export function getEnv(source: Record<string, string | undefined> = process.env): NotificationEnv {
  const parsed = parseEnv(notificationEnvSchema, source);
  return {
    ...parsed,
    LOG_LEVEL: parsed.LOG_LEVEL ?? getDefaultLogLevel(parsed.NODE_ENV),
    port: parsed.PORT ?? parsed.NOTIFICATION_SERVICE_PORT,
    trustProxy: parseTrustProxy(parsed.TRUST_PROXY, parsed.NODE_ENV),
  };
}
