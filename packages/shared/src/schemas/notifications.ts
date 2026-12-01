import { z } from "zod";
import {
  dateStringSchema,
  emailSchema,
  idSchema,
  nonNegativeIntSchema,
  positiveIntSchema,
  roleSchema,
  roomTypeSchema,
} from "./common";

export const pushSubscriptionSchema = z.object({
  endpoint: z.url("Invalid push subscription endpoint"),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

export const pushUnsubscribeSchema = z.object({
  endpoint: z.url("Invalid push subscription endpoint"),
});

export const QUEUE_NAMES = ["notifications", "maintenance"] as const;

export const QUEUE_NAME = {
  NOTIFICATIONS: "notifications",
  MAINTENANCE: "maintenance",
} as const;

export const NOTIFICATION_JOB_NAMES = [
  "booking.confirmed",
  "booking.cancelled",
  "chat.message",
] as const;

export const MAINTENANCE_JOB_NAMES = ["booking.expire", "image.resize"] as const;

export const JOB_NAME = {
  BOOKING_CONFIRMED: "booking.confirmed",
  BOOKING_CANCELLED: "booking.cancelled",
  CHAT_MESSAGE: "chat.message",
  BOOKING_EXPIRE: "booking.expire",
  IMAGE_RESIZE: "image.resize",
} as const;

export const bookingConfirmedJobSchema = z.object({
  bookingId: idSchema,
  userId: idSchema,
  guestName: z.string().min(1),
  guestEmail: emailSchema.optional(),
  roomNumber: z.string().min(1),
  roomType: roomTypeSchema,
  checkIn: dateStringSchema,
  checkOut: dateStringSchema,
  nights: positiveIntSchema,
  totalPrice: nonNegativeIntSchema,
});

export const bookingCancelledJobSchema = z.object({
  bookingId: idSchema,
  userId: idSchema,
  guestName: z.string().min(1),
  guestEmail: emailSchema.optional(),
  roomNumber: z.string().min(1),
  roomType: roomTypeSchema,
  checkIn: dateStringSchema,
  checkOut: dateStringSchema,
  totalPrice: nonNegativeIntSchema,
  refunded: z.boolean().default(false),
});

export const chatMessageJobSchema = z.object({
  conversationId: idSchema,
  messageId: idSchema,
  senderId: idSchema,
  senderRole: roleSchema,
  senderName: z.string().min(1),
  recipientUserId: idSchema,
  textPreview: z.string().min(1).max(200),
});

export const bookingExpireJobSchema = z.object({
  bookingId: idSchema,
});

export const imageResizeJobSchema = z.object({
  roomId: idSchema,
  imageId: idSchema,
  key: z.string().min(1),
});
