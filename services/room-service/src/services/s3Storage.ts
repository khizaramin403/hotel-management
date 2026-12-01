import crypto from "node:crypto";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { UploadUrlInput } from "@hotel/shared";
import { stripImageKeyExtension } from "../models/imageUrls";

export const PRESIGNED_PUT_TTL_SECONDS = 300;
export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES_PER_ROOM = 10;

const IMAGE_VARIANT_WIDTHS = [400, 800, 1600] as const;

const FILE_TYPE_TO_EXTENSION: Record<UploadUrlInput["fileType"], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export interface S3StorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
}

export interface HeadObjectResult {
  exists: boolean;
  contentLength?: number;
  contentType?: string;
}

export interface PutObjectBufferParams {
  key: string;
  body: Buffer;
  contentType: string;
  cacheControl?: string;
}

export interface ImageStorage {
  createPresignedPutUrl(params: {
    key: string;
    contentType: UploadUrlInput["fileType"];
    expiresInSeconds?: number;
  }): Promise<string>;
  headObject(key: string): Promise<HeadObjectResult>;
  getObjectBuffer(key: string): Promise<Buffer>;
  putObjectBuffer(params: PutObjectBufferParams): Promise<void>;
  deleteObjects(keys: readonly string[]): Promise<void>;
}

/** Generates a unique object key `rooms/<roomId>/<uuid>.<ext>` from an allowed MIME type. */
export function buildRoomImageKey(
  roomId: number,
  fileType: UploadUrlInput["fileType"],
  uuid: string = crypto.randomUUID(),
): string {
  const ext = FILE_TYPE_TO_EXTENSION[fileType];
  return `rooms/${roomId}/${uuid}.${ext}`;
}

/** Validates that a key belongs under `rooms/<roomId>/` and contains no traversal characters. */
export function isValidRoomImageKey(roomId: number, key: string): boolean {
  const trimmed = key.trim();
  const prefix = `rooms/${roomId}/`;
  if (!trimmed.startsWith(prefix)) {
    return false;
  }
  const filename = trimmed.slice(prefix.length);
  return /^[A-Za-z0-9._-]+$/.test(filename) && !filename.includes("..");
}

/** Builds resized WebP variant object keys (`-400.webp`, `-800.webp`, `-1600.webp`) for an original key. */
export function buildVariantKeys(key: string): string[] {
  const trimmed = key.trim();
  if (!trimmed) {
    return [];
  }
  const base = stripImageKeyExtension(trimmed);
  return IMAGE_VARIANT_WIDTHS.map((width) => `${base}-${width}.webp`);
}

function isS3NotFoundError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  const metadata = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  return (
    name === "NotFound" ||
    name === "NoSuchKey" ||
    metadata?.httpStatusCode === 404
  );
}

/** Resolves default S3 / MinIO configuration from environment variables. */
export function resolveS3StorageConfig(overrides: Partial<S3StorageConfig> = {}): S3StorageConfig {
  return {
    endpoint: overrides.endpoint ?? process.env.S3_ENDPOINT?.trim() ?? "http://localhost:9000",
    bucket: overrides.bucket ?? process.env.S3_BUCKET?.trim() ?? "hotel-images",
    region: overrides.region ?? process.env.S3_REGION?.trim() ?? "us-east-1",
    accessKey: overrides.accessKey ?? process.env.S3_ACCESS_KEY?.trim() ?? "minioadmin",
    secretKey: overrides.secretKey ?? process.env.S3_SECRET_KEY?.trim() ?? "minioadmin",
  };
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    throw new Error("S3 object body is empty");
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (
    typeof body === "object" &&
    "transformToByteArray" in body &&
    typeof (body as { transformToByteArray?: unknown }).transformToByteArray === "function"
  ) {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  if (Symbol.asyncIterator in (body as object)) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Unsupported S3 object body type");
}

/** Creates an S3/MinIO-backed `ImageStorage` using AWS SDK v3 presigned URLs and object commands. */
export function createS3ImageStorage(
  config: Partial<S3StorageConfig> = {},
  client?: S3Client,
): ImageStorage {
  const resolved = resolveS3StorageConfig(config);
  const s3 =
    client ??
    new S3Client({
      endpoint: resolved.endpoint,
      region: resolved.region,
      credentials: {
        accessKeyId: resolved.accessKey,
        secretAccessKey: resolved.secretKey,
      },
      forcePathStyle: true,
    });

  return {
    async createPresignedPutUrl(params): Promise<string> {
      const command = new PutObjectCommand({
        Bucket: resolved.bucket,
        Key: params.key,
        ContentType: params.contentType,
      });
      return getSignedUrl(s3, command, {
        expiresIn: params.expiresInSeconds ?? PRESIGNED_PUT_TTL_SECONDS,
      });
    },

    async headObject(key): Promise<HeadObjectResult> {
      try {
        const res = await s3.send(
          new HeadObjectCommand({
            Bucket: resolved.bucket,
            Key: key,
          }),
        );
        return {
          exists: true,
          contentLength: res.ContentLength,
          contentType: res.ContentType,
        };
      } catch (err: unknown) {
        if (isS3NotFoundError(err)) {
          return { exists: false };
        }
        throw err;
      }
    },

    async getObjectBuffer(key): Promise<Buffer> {
      const res = await s3.send(
        new GetObjectCommand({
          Bucket: resolved.bucket,
          Key: key,
        }),
      );
      return bodyToBuffer(res.Body);
    },

    async putObjectBuffer(params): Promise<void> {
      await s3.send(
        new PutObjectCommand({
          Bucket: resolved.bucket,
          Key: params.key,
          Body: params.body,
          ContentType: params.contentType,
          ...(params.cacheControl ? { CacheControl: params.cacheControl } : {}),
        }),
      );
    },

    async deleteObjects(keys): Promise<void> {
      const uniqueKeys = Array.from(new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0)));
      if (uniqueKeys.length === 0) {
        return;
      }

      await s3.send(
        new DeleteObjectsCommand({
          Bucket: resolved.bucket,
          Delete: {
            Objects: uniqueKeys.map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
      );
    },
  };
}
