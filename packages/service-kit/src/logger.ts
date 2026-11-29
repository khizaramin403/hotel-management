import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export type { Logger };

export interface CreateLoggerOptions {
  level?: string;
  pretty?: boolean;
  stream?: DestinationStream;
}

const DEFAULT_REDACT_PATHS = [
  "password",
  "passwordHash",
  "token",
  "refreshToken",
  "*.password",
  "*.passwordHash",
  "*.token",
  "*.refreshToken",
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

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

/** Creates a structured Pino logger scoped to a service, using pretty formatting in development. */
export function createLogger(serviceName: string, options: CreateLoggerOptions = {}): Logger {
  const usePretty = shouldUsePrettyLogger(options.pretty, Boolean(options.stream));
  const pinoOptions: LoggerOptions = {
    name: serviceName,
    base: { service: serviceName },
    level: options.level ?? process.env.LOG_LEVEL ?? "info",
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
