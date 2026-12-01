import http from "node:http";
import { Writable } from "node:stream";
import { createLogger } from "./logger";
import { gracefulShutdown } from "./shutdown";

describe("gracefulShutdown", () => {
  it("waits for in-flight HTTP requests before running closers sequentially on SIGTERM", async () => {
    const events: string[] = [];
    let releaseRequest!: () => void;
    let resolveRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      resolveRequestStarted = resolve;
    });

    const server = http.createServer((_req, res) => {
      events.push("request-start");
      resolveRequestStarted();
      releaseRequest = () => {
        events.push("request-finish");
        res.writeHead(200);
        res.end("ok");
      };
    });

    await new Promise<void>((listenResolve) => server.listen(0, "127.0.0.1", listenResolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    let exitCode: number | null = null;
    const exitDone = new Promise<void>((exitResolve) => {
      gracefulShutdown(
        server,
        [
          async () => {
            events.push("close-queues");
          },
          async () => {
            events.push("close-pool");
          },
          async () => {
            events.push("close-redis");
          },
        ],
        {
          signals: ["SIGTERM"],
          beforeServerClose: () => {
            events.push("before-server-close");
          },
          exit: (code) => {
            exitCode = code;
            exitResolve();
          },
        },
      );
    });

    const fetchPromise = fetch(`http://127.0.0.1:${address.port}/slow`);
    await requestStarted;

    process.emit("SIGTERM");
    // Allow server.close() to initiate before releasing the in-flight response.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["request-start", "before-server-close"]);

    releaseRequest();
    const res = await fetchPromise;
    expect(res.status).toBe(200);

    await exitDone;
    expect(events).toEqual([
      "request-start",
      "before-server-close",
      "request-finish",
      "close-queues",
      "close-pool",
      "close-redis",
    ]);
    expect(exitCode).toBe(0);
    expect(server.listening).toBe(false);
  });

  it("ignores duplicate signals and runs all closers even if one fails, exiting with code 1", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const logs: Array<Record<string, unknown>> = [];
    const logger = createLogger("shutdown-test", {
      level: "info",
      pretty: false,
      stream: new Writable({
        write(chunk: Buffer, _enc, cb) {
          const line = chunk.toString().trim();
          if (line) {
            logs.push(JSON.parse(line) as Record<string, unknown>);
          }
          cb();
        },
      }),
    });

    const called: string[] = [];
    let exitCode: number | null = null;
    const exitDone = new Promise<void>((resolve) => {
      gracefulShutdown(
        server,
        [
          () => {
            called.push("first");
          },
          async () => {
            called.push("failing");
            throw new Error("pool close failed");
          },
          () => {
            called.push("last");
          },
        ],
        {
          signals: ["SIGINT"],
          logger,
          exit: (code) => {
            exitCode = code;
            resolve();
          },
        },
      );
    });

    process.emit("SIGINT");
    process.emit("SIGINT");
    await exitDone;

    expect(called).toEqual(["first", "failing", "last"]);
    expect(exitCode).toBe(1);
    expect(logs.some((entry) => entry.msg === "shutdown closer failed")).toBe(true);
  });

  it("forces exit(1) when shutdown exceeds timeoutMs", async () => {
    let exitCode: number | null = null;
    const exitDone = new Promise<void>((resolve) => {
      gracefulShutdown(
        null,
        [
          () =>
            new Promise<void>(() => {
              // Intentionally never resolves to trigger timeoutMs.
            }),
        ],
        {
          signals: ["SIGTERM"],
          timeoutMs: 30,
          exit: (code) => {
            exitCode = code;
            resolve();
          },
        },
      );
    });

    process.emit("SIGTERM");
    await exitDone;
    expect(exitCode).toBe(1);
  });

  it("supports worker mode (server = null) and detach cleanup", async () => {
    const closed: string[] = [];
    let exitCode: number | null = null;

    const exitDone = new Promise<void>((resolve) => {
      gracefulShutdown(
        null,
        [
          async () => {
            closed.push("worker");
          },
          async () => {
            closed.push("pool");
          },
        ],
        {
          signals: ["SIGUSR2"],
          exit: (code) => {
            exitCode = code;
            resolve();
          },
        },
      );
    });

    process.emit("SIGUSR2");
    await exitDone;
    expect(closed).toEqual(["worker", "pool"]);
    expect(exitCode).toBe(0);

    let detachedExitCalled = false;
    const detach = gracefulShutdown(null, [], {
      signals: ["SIGUSR2"],
      exit: () => {
        detachedExitCalled = true;
      },
    });
    detach();
    process.emit("SIGUSR2");
    await new Promise((r) => setTimeout(r, 20));
    expect(detachedExitCalled).toBe(false);
  });
});
