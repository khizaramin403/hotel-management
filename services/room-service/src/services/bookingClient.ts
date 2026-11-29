import { AppError, type Logger } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import { z } from "zod";

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_RETRIES = 1;

const internalAvailabilityResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    unavailableRoomIds: z.array(z.number().int().positive()),
  }),
});

export interface BookingClientOptions {
  baseUrl?: string;
  internalKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  logger?: Logger;
}

export interface BookingClient {
  getUnavailableRoomIds(checkIn: string, checkOut: string): Promise<number[]>;
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? process.env.BOOKING_SERVICE_URL ?? "http://127.0.0.1:3003").trim();
  return trimmed.replace(/\/+$/, "");
}

/** Creates an internal HTTP client for `booking-service` with `x-internal-key`, 2 s timeout, and 1 retry. */
export function createBookingClient(options: BookingClientOptions = {}): BookingClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const logger = options.logger;

  return {
    async getUnavailableRoomIds(checkIn: string, checkOut: string): Promise<number[]> {
      const internalKey = (options.internalKey ?? process.env.INTERNAL_KEY ?? "").trim();
      if (internalKey.length === 0) {
        logger?.warn(
          { checkIn, checkOut },
          "INTERNAL_KEY is not configured for booking-service availability calls",
        );
        throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
          isOperational: false,
        });
      }

      const url = `${baseUrl}/internal/availability`;
      let lastError: unknown;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-internal-key": internalKey,
              accept: "application/json",
            },
            body: JSON.stringify({ checkIn, checkOut }),
            signal: AbortSignal.timeout(timeoutMs),
          });

          if (response.status >= 500) {
            lastError = new Error(`booking-service returned HTTP ${response.status}`);
            if (attempt < maxRetries) {
              continue;
            }
            logger?.warn(
              { checkIn, checkOut, url, status: response.status, attempt: attempt + 1 },
              "booking-service availability check failed with 5xx after retry",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
              cause: lastError,
            });
          }

          if (!response.ok) {
            logger?.warn(
              { checkIn, checkOut, url, status: response.status },
              "booking-service rejected internal availability check",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
            });
          }

          const json: unknown = await response.json();
          const parsed = internalAvailabilityResponseSchema.safeParse(json);
          if (!parsed.success) {
            logger?.warn(
              { checkIn, checkOut, url, issues: parsed.error.issues },
              "booking-service returned an invalid availability payload",
            );
            throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
              isOperational: false,
            });
          }

          return parsed.data.data.unavailableRoomIds;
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

      logger?.warn(
        { err: lastError, checkIn, checkOut, url },
        "booking-service unreachable during internal availability lookup",
      );
      throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
        isOperational: false,
        cause: lastError,
      });
    },
  };
}
