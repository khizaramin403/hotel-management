import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

interface RequestContextStore {
  requestId: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestContextStore>();

/** Returns the active request ID from AsyncLocalStorage, if inside an HTTP request lifecycle. */
export function getRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

function readRequestIdHeader(value: string | string[] | undefined): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

/** Ensures every request has an `x-request-id` header, stores it in AsyncLocalStorage, and copies it onto `req.requestId` and the response. */
export function requestId(req: Request, res: Response, next: NextFunction): void {
  const id = readRequestIdHeader(req.headers["x-request-id"]) ?? crypto.randomUUID();
  req.headers["x-request-id"] = id;
  req.requestId = id;
  res.setHeader("x-request-id", id);
  requestContextStorage.run({ requestId: id }, () => {
    next();
  });
}
