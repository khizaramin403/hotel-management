import type {
  MaintenanceJobDataMap,
  MaintenanceJobName,
  NotificationJobDataMap,
  NotificationJobName,
  QueueName,
} from "@hotel/shared";
import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import type Redis from "ioredis";
import type { Logger } from "./logger";
import { createRedis } from "./redis";

export const DEFAULT_QUEUE_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: "exponential",
    delay: 1000,
  },
  removeOnComplete: 1000,
  removeOnFail: 1000,
};

export interface GetQueueOptions {
  redisUrl?: string;
  connection?: ConnectionOptions | Redis;
  defaultJobOptions?: JobsOptions;
  logger?: Logger;
}

export type QueueDataFor<Name extends string> = Name extends "notifications"
  ? NotificationJobDataMap[NotificationJobName]
  : Name extends "maintenance"
    ? MaintenanceJobDataMap[MaintenanceJobName]
    : unknown;

export type QueueJobNameFor<Name extends string> = Name extends "notifications"
  ? NotificationJobName
  : Name extends "maintenance"
    ? MaintenanceJobName
    : string;

const cachedQueues = new Map<string, Queue>();
const trackedCustomQueues = new Set<Queue>();
let sharedQueueRedis: Redis | null = null;
let sharedQueueRedisUrl: string | null = null;

/** Creates an `ioredis` connection configured for BullMQ (`maxRetriesPerRequest: null`). */
export function createQueueConnection(redisUrl?: string, logger?: Logger): Redis {
  const resolvedUrl = redisUrl ?? process.env.REDIS_URL ?? "redis://localhost:6379";
  return createRedis(resolvedUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    logger,
  });
}

function getSharedQueueRedis(redisUrl?: string, logger?: Logger): Redis {
  const resolvedUrl = redisUrl ?? process.env.REDIS_URL ?? "redis://localhost:6379";
  if (!sharedQueueRedis || sharedQueueRedisUrl !== resolvedUrl) {
    sharedQueueRedis = createQueueConnection(resolvedUrl, logger);
    sharedQueueRedisUrl = resolvedUrl;
  }
  return sharedQueueRedis;
}

/** Returns a cached BullMQ `Queue` instance configured with retry attempts, exponential backoff, and retention defaults. */
export function getQueue<Name extends QueueName | (string & {})>(
  name: Name,
  options: GetQueueOptions = {},
): Queue<QueueDataFor<Name>, unknown, QueueJobNameFor<Name>> {
  const cacheKey = options.connection ? `custom:${name}` : `${options.redisUrl ?? process.env.REDIS_URL ?? "default"}:${name}`;
  const existing = cachedQueues.get(cacheKey);
  if (existing && !options.connection) {
    return existing as Queue<QueueDataFor<Name>, unknown, QueueJobNameFor<Name>>;
  }

  const connection = (options.connection ??
    getSharedQueueRedis(options.redisUrl, options.logger)) as ConnectionOptions;

  const queue = new Queue<QueueDataFor<Name>, unknown, QueueJobNameFor<Name>>(name, {
    connection,
    defaultJobOptions: {
      ...DEFAULT_QUEUE_JOB_OPTIONS,
      ...(options.defaultJobOptions ?? {}),
    },
  });

  if (options.logger) {
    queue.on("error", (err) => {
      options.logger?.error({ err, queue: name }, "bullmq queue error");
    });
  }

  if (!options.connection) {
    cachedQueues.set(cacheKey, queue as unknown as Queue);
  } else {
    trackedCustomQueues.add(queue as unknown as Queue);
  }

  return queue;
}

/** Closes all cached BullMQ queues and the shared queue Redis connection. */
export async function closeAllQueues(): Promise<void> {
  const queues = [
    ...Array.from(cachedQueues.values()),
    ...Array.from(trackedCustomQueues.values()),
  ];
  cachedQueues.clear();
  trackedCustomQueues.clear();

  await Promise.allSettled(queues.map((q) => q.close()));

  if (sharedQueueRedis) {
    const client = sharedQueueRedis;
    sharedQueueRedis = null;
    sharedQueueRedisUrl = null;
    await client.quit().catch(() => {
      client.disconnect();
    });
  }
}
