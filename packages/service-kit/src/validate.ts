import type { ValidationErrorDetail } from "@hotel/shared";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { z } from "zod";
import { ValidationError } from "./errors";

export type ValidationTarget = "body" | "query" | "params";

/** Validates `req.body`, `req.query`, or `req.params` with a Zod schema, forwarding 422 `ValidationError` on failure. */
export function validate<TSchema extends z.ZodType>(
  schema: TSchema,
  target: ValidationTarget = "body",
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const rawValue = req[target];
    const parsed = schema.safeParse(rawValue);

    if (!parsed.success) {
      const details: ValidationErrorDetail[] = parsed.error.issues.map((issue) => ({
        field: issue.path.length > 0 ? issue.path.map(String).join(".") : target,
        message: issue.message,
      }));
      next(new ValidationError(details, "Invalid input"));
      return;
    }

    if (target === "query") {
      // Express 5 defines req.query as a prototype getter; shadow it on the request instance with coerced query data.
      Object.defineProperty(req, "query", {
        value: parsed.data,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      (req as unknown as Record<ValidationTarget, unknown>)[target] = parsed.data;
    }

    next();
  };
}
