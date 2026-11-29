import type { Booking } from "@hotel/shared";

export interface BookingLifecycleHooks {
  onBookingConfirmed(booking: Booking): Promise<void> | void;
  onBookingCancelled(booking: Booking): Promise<void> | void;
}

/** Lifecycle hook invoked after a booking is confirmed (queues arrive in Phase 7). */
export async function onBookingConfirmed(_booking: Booking): Promise<void> {
  void _booking;
}

/** Lifecycle hook invoked after a booking is cancelled (queues arrive in Phase 7). */
export async function onBookingCancelled(_booking: Booking): Promise<void> {
  void _booking;
}

export const defaultBookingHooks: BookingLifecycleHooks = {
  onBookingConfirmed,
  onBookingCancelled,
};
