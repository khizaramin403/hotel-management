import type { Logger } from "@hotel/service-kit";
import { imageResizeJobSchema, JOB_NAME } from "@hotel/shared";
import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from "bullmq";
import type Redis from "ioredis";
import sharp from "sharp";
import { imageModel } from "../models/imageModel";
import { stripImageKeyExtension } from "../models/imageUrls";
import type { DbExecutor } from "../models/types";
import { createRoomCache, type RoomCache } from "./cache";
import { isValidRoomImageKey, type ImageStorage } from "./s3Storage";

export const IMAGE_RESIZE_QUEUE_NAME = "image-resize";
export const RESIZE_VARIANT_WIDTHS = [400, 800, 1600] as const;
export const WEBP_QUALITY = 80;
export const WEBP_CACHE_CONTROL = "public, max-age=31536000, immutable";

export interface ImageResizeRepo {
  markProcessed: typeof imageModel.markProcessed;
}

export interface ProcessImageResizeDeps {
  db: DbExecutor;
  imageStorage: ImageStorage;
  cache?: RoomCache;
  repo?: Partial<ImageResizeRepo>;
  logger?: Logger;
}

export interface CreateImageResizeWorkerOptions {
  connection: ConnectionOptions | Redis;
  db: DbExecutor;
  imageStorage: ImageStorage;
  cache?: RoomCache;
  repo?: Partial<ImageResizeRepo>;
  logger: Logger;
  concurrency?: number;
}

/** Generates 400, 800, and 1600 px WebP variants (width-only, `withoutEnlargement`, quality 80). */
export async function resizeImageToWebpVariants(
  originalBuffer: Buffer,
  key: string,
): Promise<Array<{ width: number; key: string; buffer: Buffer }>> {
  const baseKey = stripImageKeyExtension(key);

  return Promise.all(
    RESIZE_VARIANT_WIDTHS.map(async (width) => {
      const buffer = await sharp(originalBuffer)
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer();

      return {
        width,
        key: `${baseKey}-${width}.webp`,
        buffer,
      };
    }),
  );
}

/** Downloads an original room image, uploads 400/800/1600 px WebP variants, marks processed, and invalidates room cache. */
export async function processImageResizeJob(
  jobName: string,
  rawData: unknown,
  deps: ProcessImageResizeDeps,
): Promise<boolean> {
  if (jobName !== JOB_NAME.IMAGE_RESIZE) {
    deps.logger?.warn({ jobName }, "ignoring unknown job in image resize worker");
    return false;
  }

  const parsed = imageResizeJobSchema.safeParse(rawData);
  if (!parsed.success) {
    throw new UnrecoverableError(`Invalid image.resize payload: ${parsed.error.message}`);
  }

  const { roomId, imageId, key } = parsed.data;
  if (!isValidRoomImageKey(roomId, key)) {
    throw new UnrecoverableError(`Invalid room image key for image.resize: ${key}`);
  }

  const repo: ImageResizeRepo = {
    ...imageModel,
    ...(deps.repo ?? {}),
  };

  const originalBuffer = await deps.imageStorage.getObjectBuffer(key);
  const variants = await resizeImageToWebpVariants(originalBuffer, key);

  for (const variant of variants) {
    await deps.imageStorage.putObjectBuffer({
      key: variant.key,
      body: variant.buffer,
      contentType: "image/webp",
      cacheControl: WEBP_CACHE_CONTROL,
    });
  }

  const updated = await repo.markProcessed(deps.db, imageId);
  if (!updated) {
    deps.logger?.warn({ roomId, imageId, key }, "room image deleted before resize completion");
    return false;
  }

  if (deps.cache) {
    await deps.cache.invalidateRooms();
  }

  deps.logger?.info(
    { roomId, imageId, key, variants: variants.map((v) => v.key) },
    "processed image.resize variants",
  );
  return true;
}

/** Creates the BullMQ worker listening on the `image-resize` queue. */
export function createImageResizeWorker(options: CreateImageResizeWorkerOptions): Worker {
  const cache = options.cache ?? createRoomCache({ logger: options.logger });

  const worker = new Worker(
    IMAGE_RESIZE_QUEUE_NAME,
    async (job: Job) => {
      await processImageResizeJob(job.name, job.data, {
        db: options.db,
        imageStorage: options.imageStorage,
        cache,
        repo: options.repo,
        logger: options.logger,
      });
    },
    {
      connection: options.connection as ConnectionOptions,
      concurrency: options.concurrency ?? 2,
    },
  );

  worker.on("failed", (job, err) => {
    options.logger.error(
      {
        queue: IMAGE_RESIZE_QUEUE_NAME,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      },
      "image resize job failed",
    );
  });

  worker.on("error", (err) => {
    options.logger.error({ queue: IMAGE_RESIZE_QUEUE_NAME, err }, "image resize worker error");
  });

  return worker;
}
