import type http from "node:http";
import type { Logger } from "./logger";

export type ShutdownCloser = () => Promise<unknown> | unknown;

export interface GracefulShutdownOptions {
  logger?: Logger;
  timeoutMs?: number;
  signals?: readonly NodeJS.Signals[];
  exit?: (code: number) => void;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

/** Registers signal handlers to close the HTTP server and run resource closers gracefully. */
export function gracefulShutdown(
  server: http.Server,
  closers: readonly ShutdownCloser[] = [],
  options: GracefulShutdownOptions = {},
): () => void {
  const signals = options.signals ?? DEFAULT_SIGNALS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const runShutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    options.logger?.info({ signal }, "graceful shutdown started");

    const timer = setTimeout(() => {
      options.logger?.error({ timeoutMs }, "graceful shutdown timed out; forcing exit");
      exit(1);
    }, timeoutMs);
    timer.unref();

    let hasError = false;

    try {
      await new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      hasError = true;
      options.logger?.error({ err }, "failed closing HTTP server");
    }

    const results = await Promise.allSettled(closers.map((close) => Promise.resolve().then(close)));
    for (const result of results) {
      if (result.status === "rejected") {
        hasError = true;
        options.logger?.error({ err: result.reason }, "shutdown closer failed");
      }
    }

    clearTimeout(timer);
    options.logger?.info({ hasError }, "graceful shutdown complete");
    exit(hasError ? 1 : 0);
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const handler = (): void => {
      void runShutdown(signal);
    };
    listeners.set(signal, handler);
    process.on(signal, handler);
  }

  return () => {
    for (const [signal, handler] of listeners) {
      process.off(signal, handler);
    }
    listeners.clear();
  };
}
