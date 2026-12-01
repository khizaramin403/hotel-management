import { QUEUE_NAME } from "@hotel/shared";
import type { ConnectionOptions } from "bullmq";
import { closeAllQueues, DEFAULT_QUEUE_JOB_OPTIONS, getQueue } from "./queue";

describe("service-kit getQueue helper", () => {
  afterEach(async () => {
    await closeAllQueues();
  });

  it("exposes default retry, exponential backoff, and removeOnComplete options", () => {
    expect(DEFAULT_QUEUE_JOB_OPTIONS).toEqual({
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 1000,
      },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
  });

  it("creates and caches BullMQ Queue instances with default job options", async () => {
    const mockConnection = {
      status: "ready",
      on: jest.fn(),
      once: jest.fn(),
      off: jest.fn(),
      removeListener: jest.fn(),
      defineCommand: jest.fn(),
      duplicate: jest.fn(),
      quit: jest.fn().mockResolvedValue("OK"),
      disconnect: jest.fn(),
    } as unknown as ConnectionOptions;

    const queue = getQueue(QUEUE_NAME.NOTIFICATIONS, { connection: mockConnection });
    expect(queue.name).toBe("notifications");
    expect(queue.opts.defaultJobOptions).toMatchObject({
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 1000,
      },
      removeOnComplete: 1000,
    });

    await queue.close().catch(() => {});
  });
});
