import crypto from "node:crypto";
import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createLogger } from "@hotel/service-kit";
import { ERROR_CODE, imageSchema, type Image, type Role, type RoomDetail } from "@hotel/shared";
import request from "supertest";
import { createApp } from "../app";
import type { DbExecutor } from "../models/types";
import type { RoomCache } from "../services/cache";
import type { RoomServiceImageRepo, RoomServiceRoomRepo } from "../services/roomService";
import {
  buildRoomImageKey,
  buildVariantKeys,
  createS3ImageStorage,
  MAX_IMAGE_SIZE_BYTES,
  MAX_IMAGES_PER_ROOM,
} from "../services/s3Storage";
import { getEnv } from "../config/env";

const TEST_ACCESS_SECRET = "room-images-test-access-secret-123";

function signTestAccessJwt(role: Role): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: role === "admin" ? 9101 : role === "staff" ? 9102 : 9103,
      role,
      name: `${role} user`,
      email: `${role}-img@example.com`,
      iat: nowSec,
      exp: nowSec + 900,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

interface MockS3ObjectState {
  contentLength: number;
  contentType: string;
}

function createMockedS3Harness() {
  const objects = new Map<string, MockS3ObjectState>();
  const deletedBatches: string[][] = [];

  const mockClient = new S3Client({
    endpoint: "http://localhost:9000",
    region: "us-east-1",
    credentials: {
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
    },
    forcePathStyle: true,
  });

  mockClient.send = jest.fn(async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      const key = command.input.Key ?? "";
      const found = objects.get(key);
      if (!found) {
        const notFound = Object.assign(new Error("Not Found"), {
          name: "NotFound",
          $metadata: { httpStatusCode: 404 },
        });
        throw notFound;
      }
      return {
        ContentLength: found.contentLength,
        ContentType: found.contentType,
      };
    }

    if (command instanceof DeleteObjectsCommand) {
      const keys = (command.input.Delete?.Objects ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => typeof k === "string");
      deletedBatches.push(keys);
      for (const key of keys) {
        objects.delete(key);
      }
      return { Deleted: keys.map((Key) => ({ Key })) };
    }

    throw new Error("Unexpected S3 command");
  }) as unknown as S3Client["send"];

  const storage = createS3ImageStorage(
    {
      endpoint: "http://localhost:9000",
      bucket: "hotel-images",
      region: "us-east-1",
      accessKey: "minioadmin",
      secretKey: "minioadmin",
    },
    mockClient,
  );

  return { objects, deletedBatches, storage };
}

function createInMemoryRoomAndImageRepos(options: { initialImages?: Image[] } = {}) {
  const roomRecord: RoomDetail = {
    id: 1,
    number: "204",
    type: "Deluxe",
    pricePerNight: 15000,
    capacity: 2,
    facilities: ["Wi-Fi"],
    description: "Deluxe room",
    isActive: true,
    coverImage: null,
    images: [],
  };

  let images: Image[] = [...(options.initialImages ?? [])];
  let nextImageId = (images.reduce((max, img) => Math.max(max, img.id), 0) || 0) + 1;

  const roomsRepo: Partial<RoomServiceRoomRepo> = {
    async findById(_db, id) {
      if (id !== roomRecord.id) {
        return null;
      }
      const cover = images.find((img) => img.isCover) ?? images[0] ?? null;
      return {
        ...roomRecord,
        coverImage: cover,
        images: [...images],
      };
    },
  };

  const imagesRepo: Partial<RoomServiceImageRepo> = {
    async countByRoomId(_db, roomId) {
      return roomId === roomRecord.id ? images.length : 0;
    },
    async create(_db, input) {
      const isCover = input.isCover || images.length === 0;
      if (isCover) {
        images = images.map((img) => ({ ...img, isCover: false }));
      }
      const nextSort = images.reduce((max, img) => Math.max(max, img.sortOrder), -1) + 1;
      const base = (input.imageBaseUrl ?? "http://localhost:9000/hotel-images").replace(/\/+$/, "");
      const url = `${base}/${input.key}`;
      const created: Image = {
        id: nextImageId++,
        key: input.key,
        isCover,
        sortOrder: input.sortOrder ?? nextSort,
        urls: { sm: url, md: url, lg: url },
      };
      images.push(created);
      return created;
    },
    async setCover(_db, roomId, imageId) {
      if (roomId !== roomRecord.id) {
        return null;
      }
      const target = images.find((img) => img.id === imageId);
      if (!target) {
        return null;
      }
      images = images.map((img) => ({
        ...img,
        isCover: img.id === imageId,
      }));
      return images.find((img) => img.id === imageId) ?? null;
    },
    async delete(_db, roomId, imageId) {
      if (roomId !== roomRecord.id) {
        return null;
      }
      const index = images.findIndex((img) => img.id === imageId);
      if (index === -1) {
        return null;
      }
      const [removed] = images.splice(index, 1);
      if (!removed) {
        return null;
      }
      let promotedCoverId: number | null = null;
      if (removed.isCover && images.length > 0) {
        images[0] = { ...images[0]!, isCover: true };
        promotedCoverId = images[0]!.id;
      }
      return {
        id: removed.id,
        roomId,
        key: removed.key,
        wasCover: removed.isCover,
        promotedCoverId,
      };
    },
  };

  return {
    roomsRepo,
    imagesRepo,
    getImages: () => images,
  };
}

describe("Room image presigned upload, save, and delete endpoints", () => {
  const logger = createLogger("room-images-test", { level: "silent", pretty: false });

  function setupTestEnv(initialImages: Image[] = []) {
    const s3 = createMockedS3Harness();
    const repos = createInMemoryRoomAndImageRepos({ initialImages });
    const invalidateRooms = jest.fn(async () => 1);
    const resizeQueueAdd = jest.fn(async () => ({ id: "resize-job-1" }));
    const cache: RoomCache = {
      prefix: "rooms-test:",
      buildListKey: () => "list",
      buildDetailKey: (id) => `detail:${id}`,
      get: async () => null,
      set: async () => true,
      invalidateRooms,
    };

    const app = createApp({
      db: {} as DbExecutor,
      rooms: repos.roomsRepo,
      images: repos.imagesRepo,
      cache,
      imageStorage: s3.storage,
      imageResizeQueue: { add: resizeQueueAdd },
      imageBaseUrl: "http://localhost:9000/hotel-images",
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      jwtAccessSecret: TEST_ACCESS_SECRET,
      logger,
    });

    return { app, s3, repos, invalidateRooms, resizeQueueAdd };
  }

  it("requires admin role on image upload-url, save, and delete endpoints", async () => {
    const { app } = setupTestEnv();
    const staffCookie = `access_token=${signTestAccessJwt("staff")}`;
    const guestCookie = `access_token=${signTestAccessJwt("guest")}`;

    const noAuth = await request(app)
      .post("/api/v1/rooms/1/images/upload-url")
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/jpeg" });
    expect(noAuth.status).toBe(401);

    const staffRes = await request(app)
      .post("/api/v1/rooms/1/images/upload-url")
      .set("Cookie", staffCookie)
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/jpeg" });
    expect(staffRes.status).toBe(403);

    const guestSaveRes = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", guestCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: "rooms/1/test.jpg", isCover: true });
    expect(guestSaveRes.status).toBe(403);

    const guestDeleteRes = await request(app)
      .delete("/api/v1/rooms/1/images/1")
      .set("Cookie", guestCookie)
      .set("Origin", "http://localhost:3000");
    expect(guestDeleteRes.status).toBe(403);

    const guestCoverRes = await request(app)
      .patch("/api/v1/rooms/1/images/1")
      .set("Cookie", guestCookie)
      .set("Origin", "http://localhost:3000")
      .send({ isCover: true });
    expect(guestCoverRes.status).toBe(403);
  });

  it("returns a 5-minute presigned PUT URL for rooms/<roomId>/<uuid>.<ext> and validates fileType", async () => {
    const { app } = setupTestEnv();
    const adminCookie = `access_token=${signTestAccessJwt("admin")}`;

    const badMime = await request(app)
      .post("/api/v1/rooms/1/images/upload-url")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/gif" });
    expect(badMime.status).toBe(422);
    expect(badMime.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const missingRoom = await request(app)
      .post("/api/v1/rooms/999/images/upload-url")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/webp" });
    expect(missingRoom.status).toBe(404);

    const res = await request(app)
      .post("/api/v1/rooms/1/images/upload-url")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/webp" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.key).toMatch(/^rooms\/1\/[0-9a-f-]+\.webp$/);
    expect(res.body.data.uploadUrl).toContain("http://localhost:9000/hotel-images/rooms/1/");
    expect(res.body.data.uploadUrl).toContain("X-Amz-Expires=300");
  });

  it("verifies HeadObject existence and <= 5 MB size, clears prior cover, enqueues image.resize, and invalidates cache on POST /rooms/:id/images", async () => {
    const { app, s3, repos, invalidateRooms, resizeQueueAdd } = setupTestEnv();
    const adminCookie = `access_token=${signTestAccessJwt("admin")}`;

    // Cross-room / invalid key prefix rejected (422)
    const wrongKeyRes = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: "rooms/99/hack.jpg", isCover: false });
    expect(wrongKeyRes.status).toBe(422);

    // Object missing in S3 (HeadObject 404) rejected (422)
    const missingObjRes = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: "rooms/1/not-uploaded.jpg", isCover: true });
    expect(missingObjRes.status).toBe(422);

    // Object > 5 MB rejected (422)
    s3.objects.set("rooms/1/too-big.png", {
      contentLength: MAX_IMAGE_SIZE_BYTES + 1,
      contentType: "image/png",
    });
    const tooBigRes = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: "rooms/1/too-big.png", isCover: false });
    expect(tooBigRes.status).toBe(422);

    // Valid upload 1 (becomes cover automatically as first image)
    const key1 = "rooms/1/photo-1.jpg";
    s3.objects.set(key1, { contentLength: 250_000, contentType: "image/jpeg" });
    const res1 = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: key1, isCover: false });

    expect(res1.status).toBe(201);
    expect(imageSchema.safeParse(res1.body.data).success).toBe(true);
    expect(res1.body.data.isCover).toBe(true);
    expect(resizeQueueAdd).toHaveBeenCalledWith("image.resize", {
      roomId: 1,
      imageId: res1.body.data.id,
      key: key1,
    });
    expect(invalidateRooms).toHaveBeenCalledTimes(1);

    // Valid upload 2 with isCover=true -> clears previous cover flag
    const key2 = "rooms/1/photo-2.webp";
    s3.objects.set(key2, { contentLength: 512_000, contentType: "image/webp" });
    const res2 = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: key2, isCover: true });

    expect(res2.status).toBe(201);
    expect(res2.body.data.isCover).toBe(true);
    expect(repos.getImages().map((img) => ({ id: img.id, isCover: img.isCover }))).toEqual([
      { id: res1.body.data.id, isCover: false },
      { id: res2.body.data.id, isCover: true },
    ]);
    expect(invalidateRooms).toHaveBeenCalledTimes(2);
  });

  it("enforces maximum 10 images per room with 422 VALIDATION_ERROR", async () => {
    const existing: Image[] = Array.from({ length: MAX_IMAGES_PER_ROOM }, (_, idx) => ({
      id: idx + 1,
      key: `rooms/1/existing-${idx + 1}.webp`,
      isCover: idx === 0,
      sortOrder: idx,
      urls: {
        sm: `http://localhost:9000/hotel-images/rooms/1/existing-${idx + 1}.webp`,
        md: `http://localhost:9000/hotel-images/rooms/1/existing-${idx + 1}.webp`,
        lg: `http://localhost:9000/hotel-images/rooms/1/existing-${idx + 1}.webp`,
      },
    }));

    const { app, s3 } = setupTestEnv(existing);
    const adminCookie = `access_token=${signTestAccessJwt("admin")}`;

    const uploadUrlRes = await request(app)
      .post("/api/v1/rooms/1/images/upload-url")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ fileType: "image/jpeg" });
    expect(uploadUrlRes.status).toBe(422);
    expect(uploadUrlRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    s3.objects.set("rooms/1/eleventh.jpg", { contentLength: 100_000, contentType: "image/jpeg" });
    const saveRes = await request(app)
      .post("/api/v1/rooms/1/images")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ key: "rooms/1/eleventh.jpg", isCover: false });
    expect(saveRes.status).toBe(422);
    expect(saveRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("deletes DB record, removes original + variants in S3, promotes next cover, and invalidates cache", async () => {
    const initial: Image[] = [
      {
        id: 10,
        key: "rooms/1/cover-photo.jpg",
        isCover: true,
        sortOrder: 0,
        urls: {
          sm: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
          md: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
          lg: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
        },
      },
      {
        id: 11,
        key: "rooms/1/second-photo.png",
        isCover: false,
        sortOrder: 1,
        urls: {
          sm: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
          md: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
          lg: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
        },
      },
    ];

    const { app, s3, repos, invalidateRooms } = setupTestEnv(initial);
    const adminCookie = `access_token=${signTestAccessJwt("admin")}`;

    s3.objects.set("rooms/1/cover-photo.jpg", { contentLength: 120_000, contentType: "image/jpeg" });
    s3.objects.set("rooms/1/cover-photo-400.webp", { contentLength: 12_000, contentType: "image/webp" });
    s3.objects.set("rooms/1/cover-photo-800.webp", { contentLength: 24_000, contentType: "image/webp" });
    s3.objects.set("rooms/1/cover-photo-1600.webp", { contentLength: 48_000, contentType: "image/webp" });

    const missingRes = await request(app)
      .delete("/api/v1/rooms/1/images/999")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000");
    expect(missingRes.status).toBe(404);

    const deleteRes = await request(app)
      .delete("/api/v1/rooms/1/images/10")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000");
    expect(deleteRes.status).toBe(204);

    expect(repos.getImages()).toHaveLength(1);
    expect(repos.getImages()[0]).toMatchObject({ id: 11, isCover: true });
    expect(s3.deletedBatches).toEqual([
      [
        "rooms/1/cover-photo.jpg",
        "rooms/1/cover-photo-400.webp",
        "rooms/1/cover-photo-800.webp",
        "rooms/1/cover-photo-1600.webp",
      ],
    ]);
    expect(s3.objects.size).toBe(0);
    expect(invalidateRooms).toHaveBeenCalledTimes(1);
  });

  it("promotes cover image on PATCH /rooms/:id/images/:imageId and invalidates cache", async () => {
    const initial: Image[] = [
      {
        id: 10,
        key: "rooms/1/cover-photo.jpg",
        isCover: true,
        sortOrder: 0,
        urls: {
          sm: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
          md: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
          lg: "http://localhost:9000/hotel-images/rooms/1/cover-photo.jpg",
        },
      },
      {
        id: 11,
        key: "rooms/1/second-photo.png",
        isCover: false,
        sortOrder: 1,
        urls: {
          sm: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
          md: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
          lg: "http://localhost:9000/hotel-images/rooms/1/second-photo.png",
        },
      },
    ];

    const { app, repos, invalidateRooms } = setupTestEnv(initial);
    const adminCookie = `access_token=${signTestAccessJwt("admin")}`;

    const badBody = await request(app)
      .patch("/api/v1/rooms/1/images/11")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ isCover: false });
    expect(badBody.status).toBe(422);
    expect(badBody.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const notFound = await request(app)
      .patch("/api/v1/rooms/1/images/999")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ isCover: true });
    expect(notFound.status).toBe(404);

    const res = await request(app)
      .patch("/api/v1/rooms/1/images/11")
      .set("Cookie", adminCookie)
      .set("Origin", "http://localhost:3000")
      .send({ isCover: true });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ id: 11, isCover: true });
    expect(repos.getImages().map((img) => ({ id: img.id, isCover: img.isCover }))).toEqual([
      { id: 10, isCover: false },
      { id: 11, isCover: true },
    ]);
    expect(invalidateRooms).toHaveBeenCalledTimes(1);
  });

  it("rejects default minioadmin S3 credentials in production", () => {
    expect(() =>
      getEnv({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://u:p@localhost:5432/db",
        REDIS_URL: "redis://localhost:6379",
        JWT_ACCESS_SECRET: "prod-jwt-secret",
        INTERNAL_KEY: "prod-internal-key",
        S3_ACCESS_KEY: "minioadmin",
        S3_SECRET_KEY: "minioadmin",
      }),
    ).toThrow(/S3_ACCESS_KEY|S3_SECRET_KEY/);
  });

  it("builds key and variant helpers accurately", () => {
    expect(buildRoomImageKey(42, "image/jpeg", "abc-123")).toBe("rooms/42/abc-123.jpg");
    expect(buildRoomImageKey(42, "image/png", "abc-123")).toBe("rooms/42/abc-123.png");
    expect(buildVariantKeys("rooms/42/abc-123.jpg")).toEqual([
      "rooms/42/abc-123-400.webp",
      "rooms/42/abc-123-800.webp",
      "rooms/42/abc-123-1600.webp",
    ]);
  });
});
