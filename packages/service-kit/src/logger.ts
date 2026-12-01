import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";
import { getRequestId } from "./requestId";

export type { Logger };

export interface CreateLoggerOptions {
  level?: string;
  pretty?: boolean;
  stream?: DestinationStream;
}

const DEFAULT_REDACT_PATHS = [
  "password",
  "passwordHash",
  "newPassword",
  "currentPassword",
  "token",
  "accessToken",
  "refreshToken",
  "authorization",
  "cookie",
  "cookies",
  "*.password",
  "*.passwordHash",
  "*.newPassword",
  "*.currentPassword",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.authorization",
  "*.cookie",
  "*.cookies",
  "headers.authorization",
  "headers.cookie",
  'headers["set-cookie"]',
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["set-cookie"]',
  "*.headers.authorization",
  "*.headers.cookie",
  '*.headers["set-cookie"]',
  'res.headers["set-cookie"]',
];

/** Returns the default log level for an environment (`silent` in test, `debug` in development, `info` in production). */
export function getDefaultLogLevel(nodeEnv: string | undefined = process.env.NODE_ENV): string {
  switch (nodeEnv) {
    case "test":
      return "silent";
    case "development":
      return "debug";
    default:
      return "info";
  }
}

/** Determines whether human-readable pretty logging should be enabled. */
export function shouldUsePrettyLogger(prettyOption?: boolean, hasCustomStream = false): boolean {
  if (hasCustomStream) {
    return false;
  }
  if (prettyOption !== undefined) {
    return prettyOption;
  }
  return (process.env.NODE_ENV ?? "development") === "development";
}

/** Creates a structured Pino logger scoped to a service, merging active requestId and redacting sensitive fields. */
export function createLogger(serviceName: string, options: CreateLoggerOptions = {}): Logger {
  const usePretty = shouldUsePrettyLogger(options.pretty, Boolean(options.stream));
  const pinoOptions: LoggerOptions = {
    name: serviceName,
    base: { service: serviceName },
    level: options.level ?? process.env.LOG_LEVEL ?? getDefaultLogLevel(),
    mixin() {
      const reqId = getRequestId();
      return reqId ? { requestId: reqId } : {};
    },
    redact: {
      paths: DEFAULT_REDACT_PATHS,
      censor: "[REDACTED]",
    },
    ...(usePretty
      ? {
          transport: {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "SYS:standard",
              ignore: "pid,hostname",
            },
          },
        }
      : {}),
  };

  return options.stream ? pino(pinoOptions, options.stream) : pino(pinoOptions);
}
