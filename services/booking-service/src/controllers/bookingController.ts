import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type { CreateBookingInput } from "@hotel/shared";
import type { Request, Response } from "express";
import type { BookingService } from "../services/bookingService";

export interface BookingController {
  createBooking(req: Request, res: Response): Promise<void>;
}

/** Creates Express route handlers delegating booking operations to `BookingService`. */
export function createBookingController(bookingService: BookingService): BookingController {
  return {
    async createBooking(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const input = req.body as CreateBookingInput;
      const idempotencyKey =
        typeof res.locals.idempotencyKey === "string" ? res.locals.idempotencyKey : "";
      const result = await bookingService.createBooking(req.user, input, idempotencyKey);

      if (result.isReplay) {
        ok(res, result.booking);
        return;
      }
      created(res, result.booking);
    },
  };
}
