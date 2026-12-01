import type http from "node:http";
import type { Logger } from "./logger";
import { closeSentry } from "./sentry";

export type ShutdownCloser = () => Promise<unknown> | unknown;

export interface GracefulShutdownOptions {
  logger?: Logger;
  timeoutMs?: number;
  signals?: readonly NodeJS.Signals[];
  beforeServerClose?: ShutdownCloser;
  exit?: (code: number) => void;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

/**
 * Registers signal handlers to run optional pre-close hooks, stop accepting new HTTP connections
 * while draining in-flight requests, close resource closers sequentially, and exit cleanly.
 */
export function gracefulShutdown(
  server: http.Server | null,
  closers: readonly ShutdownCloser[] = [],
  options: GracefulShutdownOptions = {},
): () => void {
  const signals = options.signals ?? DEFAULT_SIGNALS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const listeners = new Map<NodeJS.Signals, () => void>();
  const detach = (): void => {
    for (const [signal, handler] of listeners) {
      process.off(signal, handler);
    }
    listeners.clear();
  };

  const runShutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    options.logger?.info({ signal }, "graceful shutdown started");

    const timer = setTimeout(() => {
      options.logger?.error({ timeoutMs }, "graceful shutdown timed out; forcing exit");
      detach();
      exit(1);
    }, timeoutMs);
    timer.unref();

    let hasError = false;

    if (options.beforeServerClose) {
      try {
        await options.beforeServerClose();
      } catch (err) {
        hasError = true;
        options.logger?.error({ err }, "pre-shutdown hook failed");
      }
    }

    if (server) {
      try {
        await new Promise<void>((resolve, reject) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeIdleConnections?.();
        });
      } catch (err) {
        hasError = true;
        options.logger?.error({ err }, "failed closing HTTP server");
      }
    }

    for (const close of closers) {
      try {
        await close();
      } catch (err) {
        hasError = true;
        options.logger?.error({ err }, "shutdown closer failed");
      }
    }

    await closeSentry();

    clearTimeout(timer);
    detach();
    options.logger?.info({ hasError }, "graceful shutdown complete");
    exit(hasError ? 1 : 0);
  };

  for (const signal of signals) {
    const handler = (): void => {
      void runShutdown(signal);
    };
    listeners.set(signal, handler);
    process.on(signal, handler);
  }

  return detach;
}
