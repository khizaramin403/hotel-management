import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type {
  AvailabilityQuery,
  BookingsQuery,
  CreateBookingInput,
  IdParam,
  ReportQuery,
  SetStatusInput,
  SimulatePaymentInput,
} from "@hotel/shared";
import type { Request, Response } from "express";
import type { BookingService } from "../services/bookingService";

export interface BookingController {
  createBooking(req: Request, res: Response): Promise<void>;
  listMyBookings(req: Request, res: Response): Promise<void>;
  getBooking(req: Request, res: Response): Promise<void>;
  cancelBooking(req: Request, res: Response): Promise<void>;
  listBookings(req: Request, res: Response): Promise<void>;
  updateBookingStatus(req: Request, res: Response): Promise<void>;
  startPayment(req: Request, res: Response): Promise<void>;
  handlePaymentWebhook(req: Request, res: Response): Promise<void>;
  simulatePayment(req: Request, res: Response): Promise<void>;
  getUnavailableRoomIds(req: Request, res: Response): Promise<void>;
  getSalesReport(req: Request, res: Response): Promise<void>;
  getOccupancyReport(req: Request, res: Response): Promise<void>;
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

    async listMyBookings(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const query = req.query as unknown as BookingsQuery;
      const result = await bookingService.listMyBookings(req.user.id, query);
      ok(res, result.items, result.meta);
    },

    async getBooking(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const { id } = req.params as unknown as IdParam;
      const booking = await bookingService.getBookingById(req.user, id);
      ok(res, booking);
    },

    async cancelBooking(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const { id } = req.params as unknown as IdParam;
      const booking = await bookingService.cancelBooking(req.user, id);
      ok(res, booking);
    },

    async listBookings(req: Request, res: Response): Promise<void> {
      const query = req.query as unknown as BookingsQuery;
      const result = await bookingService.listAllBookings(query);
      ok(res, result.items, result.meta);
    },

    async updateBookingStatus(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const { status } = req.body as SetStatusInput;
      const booking = await bookingService.updateBookingStatus(id, status);
      ok(res, booking);
    },

    async startPayment(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const { id } = req.params as unknown as IdParam;
      const result = await bookingService.startPayment(req.user, id);
      ok(res, result);
    },

    async handlePaymentWebhook(req: Request, res: Response): Promise<void> {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const rawSig = req.headers["x-signature"];
      const signature = typeof rawSig === "string" ? rawSig : undefined;
      const result = await bookingService.handlePaymentWebhook(rawBody, signature);
      ok(res, result);
    },

    async simulatePayment(req: Request, res: Response): Promise<void> {
      const { paymentId } = req.params as unknown as { paymentId: number };
      const { status } = req.body as SimulatePaymentInput;
      const result = await bookingService.simulatePayment(paymentId, status);
      ok(res, result);
    },

    async getUnavailableRoomIds(req: Request, res: Response): Promise<void> {
      const { checkIn, checkOut } = req.body as AvailabilityQuery;
      const unavailableRoomIds = await bookingService.getUnavailableRoomIds(checkIn, checkOut);
      ok(res, { unavailableRoomIds });
    },

    async getSalesReport(req: Request, res: Response): Promise<void> {
      const query = req.query as unknown as ReportQuery;
      const report = await bookingService.getSalesReport(query);
      ok(res, report);
    },

    async getOccupancyReport(req: Request, res: Response): Promise<void> {
      const query = req.query as unknown as ReportQuery;
      const report = await bookingService.getOccupancyReport(query);
      ok(res, report);
    },
  };
}
