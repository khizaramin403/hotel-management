import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createLogger } from "@hotel/service-kit";
import { JOB_NAME } from "@hotel/shared";
import { UnrecoverableError } from "bullmq";
import sharp from "sharp";
import { buildImageUrls } from "../models/imageUrls";
import type { DbExecutor } from "../models/types";
import type { RoomCache } from "./cache";
import { processImageResizeJob, WEBP_CACHE_CONTROL } from "./imageResizeService";
import { createS3ImageStorage } from "./s3Storage";

describe("imageUrls processed vs unprocessed", () => {
  it("points sm, md, and lg to original key before processing and to 400/800/1600 WebP variants once processed", () => {
    const key = "rooms/5/photo-1.jpg";
    const base = "http://localhost:9000/hotel-images";

    expect(buildImageUrls(key, base, false)).toEqual({
      sm: "http://localhost:9000/hotel-images/rooms/5/photo-1.jpg",
      md: "http://localhost:9000/hotel-images/rooms/5/photo-1.jpg",
      lg: "http://localhost:9000/hotel-images/rooms/5/photo-1.jpg",
    });

    expect(buildImageUrls(key, base, true)).toEqual({
      sm: "http://localhost:9000/hotel-images/rooms/5/photo-1-400.webp",
      md: "http://localhost:9000/hotel-images/rooms/5/photo-1-800.webp",
      lg: "http://localhost:9000/hotel-images/rooms/5/photo-1-1600.webp",
    });
  });
});

describe("imageResizeService with sharp fixture", () => {
  const logger = createLogger("room-resize-test", { level: "silent", pretty: false });

  it("downloads original image, writes 400/800/1600 WebP variants without enlargement, sets immutable cache-control, marks processed, and invalidates cache", async () => {
    const fixtureBuffer = await sharp({
      create: {
        width: 1200,
        height: 800,
        channels: 3,
        background: { r: 31, g: 77, b: 69 },
      },
    })
      .jpeg({ quality: 90 })
      .toBuffer();

    const storedObjects = new Map<
      string,
      { body: Buffer; contentType?: string; cacheControl?: string }
    >();
    storedObjects.set("rooms/5/sample-room.jpg", {
      body: fixtureBuffer,
      contentType: "image/jpeg",
    });

    const mockS3Client = new S3Client({
      endpoint: "http://localhost:9000",
      region: "us-east-1",
      credentials: { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" },
      forcePathStyle: true,
    });

    mockS3Client.send = jest.fn(async (command: unknown) => {
      if (command instanceof GetObjectCommand) {
        const key = command.input.Key ?? "";
        const entry = storedObjects.get(key);
        if (!entry) {
          throw Object.assign(new Error("NoSuchKey"), {
            name: "NoSuchKey",
            $metadata: { httpStatusCode: 404 },
          });
        }
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array(entry.body),
          },
        };
      }

      if (command instanceof PutObjectCommand) {
        const key = command.input.Key ?? "";
        const body = Buffer.isBuffer(command.input.Body)
          ? command.input.Body
          : Buffer.from(command.input.Body as Uint8Array);
        storedObjects.set(key, {
          body,
          contentType: command.input.ContentType,
          cacheControl: command.input.CacheControl,
        });
        return {};
      }

      throw new Error("Unexpected S3 command");
    }) as unknown as S3Client["send"];

    const imageStorage = createS3ImageStorage(
      {
        endpoint: "http://localhost:9000",
        bucket: "hotel-images",
        region: "us-east-1",
        accessKey: "minioadmin",
        secretKey: "minioadmin",
      },
      mockS3Client,
    );

    const markProcessed = jest.fn(async (_db: DbExecutor, imageId: number) => ({
      id: imageId,
      roomId: 5,
    }));
    const invalidateRooms = jest.fn(async () => 1);
    const cache: RoomCache = {
      prefix: "rooms-resize-test:",
      buildListKey: () => "list",
      buildDetailKey: (id) => `detail:${id}`,
      get: async () => null,
      set: async () => true,
      invalidateRooms,
    };

    const result = await processImageResizeJob(
      JOB_NAME.IMAGE_RESIZE,
      { roomId: 5, imageId: 42, key: "rooms/5/sample-room.jpg" },
      {
        db: {} as DbExecutor,
        imageStorage,
        cache,
        repo: { markProcessed },
        logger,
      },
    );

    expect(result).toBe(true);
    expect(markProcessed).toHaveBeenCalledWith(expect.anything(), 42);
    expect(invalidateRooms).toHaveBeenCalledTimes(1);

    const expectedVariants = [
      { key: "rooms/5/sample-room-400.webp", expectedWidth: 400 },
      { key: "rooms/5/sample-room-800.webp", expectedWidth: 800 },
      { key: "rooms/5/sample-room-1600.webp", expectedWidth: 1200 },
    ];

    for (const variant of expectedVariants) {
      const uploaded = storedObjects.get(variant.key);
      expect(uploaded).toBeDefined();
      expect(uploaded?.contentType).toBe("image/webp");
      expect(uploaded?.cacheControl).toBe(WEBP_CACHE_CONTROL);

      const meta = await sharp(uploaded!.body).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBe(variant.expectedWidth);
    }
  });

  it("throws UnrecoverableError on invalid payload or mismatched room key", async () => {
    const imageStorage = createS3ImageStorage();

    await expect(
      processImageResizeJob(
        JOB_NAME.IMAGE_RESIZE,
        { roomId: "bad", imageId: 1, key: "rooms/1/a.jpg" },
        { db: {} as DbExecutor, imageStorage, logger },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    await expect(
      processImageResizeJob(
        JOB_NAME.IMAGE_RESIZE,
        { roomId: 1, imageId: 1, key: "rooms/99/other.jpg" },
        { db: {} as DbExecutor, imageStorage, logger },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
