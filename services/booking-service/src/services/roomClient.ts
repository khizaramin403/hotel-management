import { AppError, type Logger } from "@hotel/service-kit";
import { ERROR_CODE, roomSchema, type Room } from "@hotel/shared";
import { z } from "zod";

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_RETRIES = 1;

const internalRoomResponseSchema = z.object({
  success: z.literal(true),
  data: roomSchema,
});

export interface RoomClientOptions {
  baseUrl?: string;
  internalKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  logger?: Logger;
}

export interface RoomClient {
  getRoomById(roomId: number): Promise<Room | null>;
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? process.env.ROOM_SERVICE_URL ?? "http://127.0.0.1:3002").trim();
  return trimmed.replace(/\/+$/, "");
}

/** Creates an internal HTTP client for `room-service` with `x-internal-key`, 2 s timeout, and 1 retry. */
export function createRoomClient(options: RoomClientOptions = {}): RoomClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const logger = options.logger;

  return {
    async getRoomById(roomId: number): Promise<Room | null> {
      const internalKey = (options.internalKey ?? process.env.INTERNAL_KEY ?? "").trim();
      if (internalKey.length === 0) {
        logger?.error({ roomId }, "INTERNAL_KEY is not configured for room-service calls");
        throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
          isOperational: false,
        });
      }

      const url = `${baseUrl}/internal/rooms/${roomId}`;
      let lastError: unknown;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          const response = await fetch(url, {
            method: "GET",
            headers: {
              "x-internal-key": internalKey,
              accept: "application/json",
            },
            signal: AbortSignal.timeout(timeoutMs),
          });

          if (response.status === 404) {
            return null;
          }

          if (response.status >= 500) {
            lastError = new Error(`room-service returned HTTP ${response.status}`);
            if (attempt < maxRetries) {
              continue;
            }
            logger?.error(
              { roomId, url, status: response.status, attempt: attempt + 1 },
              "room-service failed with 5xx after retry",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
              cause: lastError,
            });
          }

          if (!response.ok) {
            logger?.error(
              { roomId, url, status: response.status },
              "room-service rejected internal room lookup",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
            });
          }

          const json: unknown = await response.json();
          const parsed = internalRoomResponseSchema.safeParse(json);
          if (!parsed.success) {
            logger?.error(
              { roomId, url, issues: parsed.error.issues },
              "room-service returned an invalid room payload",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
            });
          }

          return parsed.data.data;
        } catch (err: unknown) {
          if (err instanceof AppError) {
            throw err;
          }
          lastError = err;
          if (attempt < maxRetries) {
            continue;
          }
        }
      }

      logger?.error(
        { err: lastError, roomId, url },
        "room-service unreachable during internal room lookup",
      );
      throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
        isOperational: false,
        cause: lastError,
      });
    },
  };
}
