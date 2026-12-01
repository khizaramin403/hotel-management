import { createLogger, DEFAULT_QUEUE_JOB_OPTIONS } from "@hotel/service-kit";
import { JOB_NAME } from "@hotel/shared";
import { UnrecoverableError } from "bullmq";
import type { SendMailOptions, Transporter } from "nodemailer";
import { createMailer } from "../services/mailer";
import type { PushPayload, PushService, SendPushSummary } from "../services/pushService";
import {
  renderBookingCancelledEmail,
  renderBookingConfirmedEmail,
} from "../templates/emailTemplates";
import {
  processMaintenanceJob,
  processNotificationJob,
} from "./notificationProcessor";

type MockSendMail = (mailOptions: SendMailOptions) => Promise<{ messageId: string }>;

function createMockTransport(sendImpl?: MockSendMail) {
  const sendMail = jest.fn(
    sendImpl ?? (async () => ({ messageId: "mock-msg-1" })),
  );
  const close = jest.fn();
  const transport = { sendMail, close } as unknown as Transporter;
  return { transport, sendMail, close };
}

describe("email templates", () => {
  it("renders confirmation HTML + text with brand colors, no images, and escaped content", () => {
    const email = renderBookingConfirmedEmail({
      bookingId: 1041,
      userId: 5,
      guestName: "Sara <script>Khan</script>",
      guestEmail: "sara@example.com",
      roomNumber: "201",
      roomType: "Deluxe",
      checkIn: "2026-12-10",
      checkOut: "2026-12-12",
      nights: 2,
      totalPrice: 33000,
    });

    expect(email.subject).toBe("Booking confirmed (BK-1041) - Grand Hotel");
    expect(email.html).toContain("#1F4D45");
    expect(email.html).toContain("#F7F6F2");
    expect(email.html).toContain("BK-1041");
    expect(email.html).toContain("PKR 33,000");
    expect(email.html).not.toMatch(/<img\b/i);
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.text).toContain("Booking Confirmed (BK-1041)");
    expect(email.text).toContain("PKR 33,000");
  });

  it("renders cancellation HTML + text with brand colors and no images", () => {
    const email = renderBookingCancelledEmail({
      bookingId: 1042,
      userId: 5,
      guestName: "Omar Sheikh",
      guestEmail: "omar@example.com",
      roomNumber: "301",
      roomType: "Suite",
      checkIn: "2026-12-15",
      checkOut: "2026-12-17",
      totalPrice: 60000,
      refunded: true,
    });

    expect(email.subject).toBe("Booking cancelled (BK-1042) - Grand Hotel");
    expect(email.html).toContain("#B42318");
    expect(email.html).toContain("Refund initiated");
    expect(email.html).not.toMatch(/<img\b/i);
    expect(email.text).toContain("Booking Cancelled (BK-1042)");
    expect(email.text).toContain("Refund initiated");
  });
});

describe("notificationProcessor with mocked transport", () => {
  const logger = createLogger("notification-worker-test", { level: "silent", pretty: false });

  it("processes booking.confirmed and booking.cancelled jobs via mocked nodemailer transport", async () => {
    const { transport, sendMail } = createMockTransport();
    const mailer = createMailer(
      { host: "localhost", port: 1025, from: "noreply@hotel.local" },
      transport,
    );

    await processNotificationJob(
      JOB_NAME.BOOKING_CONFIRMED,
      {
        bookingId: 101,
        userId: 5,
        guestName: "Sara Khan",
        guestEmail: "sara@example.com",
        roomNumber: "201",
        roomType: "Deluxe",
        checkIn: "2026-12-10",
        checkOut: "2026-12-12",
        nights: 2,
        totalPrice: 33000,
      },
      { mailer, logger },
    );

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "noreply@hotel.local",
        to: "sara@example.com",
        subject: "Booking confirmed (BK-101) - Grand Hotel",
        html: expect.stringContaining("BK-101"),
        text: expect.stringContaining("BK-101"),
      }),
    );

    await processNotificationJob(
      JOB_NAME.BOOKING_CANCELLED,
      {
        bookingId: 102,
        userId: 5,
        guestName: "Sara Khan",
        guestEmail: "sara@example.com",
        roomNumber: "201",
        roomType: "Deluxe",
        checkIn: "2026-12-10",
        checkOut: "2026-12-12",
        totalPrice: 33000,
        refunded: false,
      },
      { mailer, logger },
    );

    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "sara@example.com",
        subject: "Booking cancelled (BK-102) - Grand Hotel",
      }),
    );

    await processNotificationJob(
      JOB_NAME.CHAT_MESSAGE,
      {
        conversationId: 1,
        messageId: 12,
        senderId: 2,
        senderRole: "staff",
        senderName: "Reception",
        recipientUserId: 5,
        textPreview: "Your room is ready.",
      },
      { mailer, logger },
    );

    await processMaintenanceJob(JOB_NAME.BOOKING_EXPIRE, { bookingId: 101 }, { logger });
    await processMaintenanceJob(
      JOB_NAME.IMAGE_RESIZE,
      { roomId: 1, imageId: 2, key: "rooms/1/cover.webp" },
      { logger },
    );
  });

  it("throws UnrecoverableError on invalid job payload", async () => {
    const { transport } = createMockTransport();
    const mailer = createMailer(
      { host: "localhost", port: 1025, from: "noreply@hotel.local" },
      transport,
    );

    await expect(
      processNotificationJob(JOB_NAME.BOOKING_CONFIRMED, { bookingId: "bad" }, { mailer, logger }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("rethrows transient transport errors so BullMQ retries up to 3 attempts with exponential backoff", async () => {
    const { transport, sendMail } = createMockTransport(async () => {
      if (sendMail.mock.calls.length < 3) {
        throw new Error("SMTP connection refused");
      }
      return { messageId: "recovered-on-attempt-3" };
    });

    const mailer = createMailer(
      { host: "localhost", port: 1025, from: "noreply@hotel.local" },
      transport,
    );

    const payload = {
      bookingId: 303,
      userId: 7,
      guestName: "Ayesha",
      guestEmail: "ayesha@example.com",
      roomNumber: "102",
      roomType: "Single",
      checkIn: "2026-12-20",
      checkOut: "2026-12-21",
      nights: 1,
      totalPrice: 6600,
    };

    const maxAttempts = DEFAULT_QUEUE_JOB_OPTIONS.attempts ?? 3;
    const baseDelay =
      typeof DEFAULT_QUEUE_JOB_OPTIONS.backoff === "object" &&
      DEFAULT_QUEUE_JOB_OPTIONS.backoff !== null
        ? (DEFAULT_QUEUE_JOB_OPTIONS.backoff.delay ?? 1000)
        : 1000;

    expect(maxAttempts).toBe(3);
    expect(DEFAULT_QUEUE_JOB_OPTIONS.backoff).toEqual({
      type: "exponential",
      delay: 1000,
    });
    expect(DEFAULT_QUEUE_JOB_OPTIONS.removeOnComplete).toBe(1000);

    const recordedBackoffMs: number[] = [];
    let succeeded = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await processNotificationJob(JOB_NAME.BOOKING_CONFIRMED, payload, { mailer, logger });
        succeeded = true;
        break;
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(UnrecoverableError);
        recordedBackoffMs.push(baseDelay * 2 ** (attempt - 1));
      }
    }

    expect(succeeded).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(3);
    expect(recordedBackoffMs).toEqual([1000, 2000]);
  });

  it("sends web push on booking.confirmed and chat.message jobs and retries failed chat pushes", async () => {
    const { transport, sendMail } = createMockTransport();
    const mailer = createMailer(
      { host: "localhost", port: 1025, from: "noreply@hotel.local" },
      transport,
    );

    const sendPushToUser = jest.fn<Promise<SendPushSummary>, [number, PushPayload]>(async () => ({
      attempted: 1,
      sent: 1,
      removed: 0,
      failed: 0,
      lastError: null,
    }));
    const pushService = {
      getPublicKey: jest.fn(),
      subscribe: jest.fn(),
      unsubscribe: jest.fn(),
      sendPushToUser,
    } as unknown as PushService;

    await processNotificationJob(
      JOB_NAME.BOOKING_CONFIRMED,
      {
        bookingId: 501,
        userId: 12,
        guestName: "Sara Khan",
        guestEmail: "sara@example.com",
        roomNumber: "204",
        roomType: "Deluxe",
        checkIn: "2026-12-10",
        checkOut: "2026-12-12",
        nights: 2,
        totalPrice: 33000,
      },
      { mailer, pushService, logger },
    );

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendPushToUser).toHaveBeenCalledWith(12, {
      title: "Booking confirmed - Grand Hotel",
      body: "Booking BK-501 (Deluxe 204) is confirmed.",
      url: "/my-bookings",
      tag: "booking-501",
    });

    await processNotificationJob(
      JOB_NAME.CHAT_MESSAGE,
      {
        conversationId: 8,
        messageId: 44,
        senderId: 2,
        senderRole: "staff",
        senderName: "Reception",
        recipientUserId: 12,
        textPreview: "Your room is ready.",
      },
      { mailer, pushService, logger },
    );

    expect(sendPushToUser).toHaveBeenCalledWith(12, {
      title: "New message from Reception",
      body: "Your room is ready.",
      url: "/chat",
      tag: "chat-8",
    });

    sendPushToUser.mockResolvedValueOnce({
      attempted: 1,
      sent: 0,
      removed: 0,
      failed: 1,
      lastError: new Error("Push gateway unavailable"),
    });

    await expect(
      processNotificationJob(
        JOB_NAME.CHAT_MESSAGE,
        {
          conversationId: 8,
          messageId: 45,
          senderId: 12,
          senderRole: "guest",
          senderName: "Sara Khan",
          recipientUserId: 2,
          textPreview: "Thank you!",
        },
        { mailer, pushService, logger },
      ),
    ).rejects.toThrow("Push gateway unavailable");
  });
});
