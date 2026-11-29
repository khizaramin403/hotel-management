import type { CursorMeta, PaginationMeta } from "@hotel/shared";
import type { Response } from "express";

export type ResponseMeta = PaginationMeta | CursorMeta;

/** Sends a `200 OK` JSON envelope with optional pagination metadata. */
export function ok<T>(res: Response, data: T, meta?: ResponseMeta): Response {
  if (meta !== undefined) {
    return res.status(200).json({
      success: true,
      data,
      meta,
    });
  }

  return res.status(200).json({
    success: true,
    data,
  });
}

/** Sends a `201 Created` JSON envelope. */
export function created<T>(res: Response, data: T): Response {
  return res.status(201).json({
    success: true,
    data,
  });
}
