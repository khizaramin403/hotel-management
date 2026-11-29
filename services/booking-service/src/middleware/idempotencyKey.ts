import { BadRequestError, ValidationError } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const uuidSchema = z.uuid();

/**
 * Validates the `Idempotency-Key` header on booking creation:
 * missing/empty -> 400 `IDEMPOTENCY_KEY_REQUIRED`, non-UUID -> 422 `VALIDATION_ERROR`.
 */
export function requireIdempotencyKey(req: Request, res: Response, next: NextFunction): void {
  const rawHeader = req.headers["idempotency-key"];
  const rawKey = typeof rawHeader === "string" ? rawHeader.trim() : "";

  if (rawKey.length === 0) {
    next(
      new BadRequestError(
        "Idempotency-Key header is required",
        ERROR_CODE.IDEMPOTENCY_KEY_REQUIRED,
      ),
    );
    return;
  }

  const parsed = uuidSchema.safeParse(rawKey);
  if (!parsed.success) {
    next(
      new ValidationError(
        [{ field: "idempotencyKey", message: "Idempotency-Key must be a valid UUID" }],
        "Invalid input",
      ),
    );
    return;
  }

  res.locals.idempotencyKey = parsed.data.toLowerCase();
  next();
}
