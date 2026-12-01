import type {
  BookingCancelledJobPayload,
  BookingConfirmedJobPayload,
} from "@hotel/shared";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const BRAND_COLORS = {
  canvas: "#F7F6F2",
  surface: "#FFFFFF",
  border: "#E7E5DF",
  primary: "#1F4D45",
  primaryDark: "#14312C",
  ink: "#1F2933",
  muted: "#5B6472",
  successBg: "#E7F4EC",
  successText: "#1F6B42",
  errorBg: "#FDECEA",
  errorText: "#B42318",
} as const;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatPkr(amount: number): string {
  return `PKR ${amount.toLocaleString("en-US")}`;
}

function wrapEmailLayout(params: {
  badgeText: string;
  badgeBg: string;
  badgeTextColor: string;
  heading: string;
  intro: string;
  rows: ReadonlyArray<{ label: string; value: string }>;
  footerNote: string;
}): string {
  const rowsHtml = params.rows
    .map(
      (row) => `
        <tr>
          <td style="padding:10px 0;border-bottom:1px solid ${BRAND_COLORS.border};font-size:14px;color:${BRAND_COLORS.muted};">${escapeHtml(row.label)}</td>
          <td style="padding:10px 0;border-bottom:1px solid ${BRAND_COLORS.border};font-size:14px;font-weight:600;color:${BRAND_COLORS.ink};text-align:right;">${escapeHtml(row.value)}</td>
        </tr>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(params.heading)}</title>
  </head>
  <body style="margin:0;padding:24px 16px;background-color:${BRAND_COLORS.canvas};color:${BRAND_COLORS.ink};font-family:Inter,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background-color:${BRAND_COLORS.surface};border:1px solid ${BRAND_COLORS.border};border-radius:12px;overflow:hidden;">
      <tr>
        <td style="background-color:${BRAND_COLORS.primaryDark};padding:20px 24px;color:#FFFFFF;font-size:18px;font-weight:600;">
          Grand Hotel
        </td>
      </tr>
      <tr>
        <td style="padding:24px;">
          <span style="display:inline-block;padding:4px 10px;border-radius:4px;background-color:${params.badgeBg};color:${params.badgeTextColor};font-size:12px;font-weight:600;">
            ${escapeHtml(params.badgeText)}
          </span>
          <h1 style="margin:14px 0 8px;font-size:22px;line-height:30px;color:${BRAND_COLORS.primary};font-family:Georgia,serif;">
            ${escapeHtml(params.heading)}
          </h1>
          <p style="margin:0 0 20px;font-size:14px;line-height:22px;color:${BRAND_COLORS.ink};">
            ${escapeHtml(params.intro)}
          </p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid ${BRAND_COLORS.border};">
            ${rowsHtml}
          </table>
          <p style="margin:20px 0 0;font-size:13px;line-height:20px;color:${BRAND_COLORS.muted};">
            ${escapeHtml(params.footerNote)}
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/** Renders the booking confirmation email (brand-styled HTML without images + plain text). */
export function renderBookingConfirmedEmail(
  payload: BookingConfirmedJobPayload,
): RenderedEmail {
  const reference = `BK-${payload.bookingId}`;
  const totalFormatted = formatPkr(payload.totalPrice);
  const subject = `Booking confirmed (${reference}) - Grand Hotel`;

  const html = wrapEmailLayout({
    badgeText: "Confirmed",
    badgeBg: BRAND_COLORS.successBg,
    badgeTextColor: BRAND_COLORS.successText,
    heading: `Your stay is confirmed, ${payload.guestName}`,
    intro: `Thank you for booking with Grand Hotel. Your reservation ${reference} is confirmed.`,
    rows: [
      { label: "Booking reference", value: reference },
      { label: "Room", value: `Room ${payload.roomNumber} (${payload.roomType})` },
      { label: "Check-in", value: payload.checkIn },
      { label: "Check-out", value: payload.checkOut },
      { label: "Nights", value: String(payload.nights) },
      { label: "Total paid", value: totalFormatted },
    ],
    footerNote: "Check-in opens at 2:00 PM. Reply via reception chat if you need assistance.",
  });

  const text = [
    `Grand Hotel - Booking Confirmed (${reference})`,
    "",
    `Hello ${payload.guestName},`,
    `Your reservation ${reference} is confirmed.`,
    "",
    `Booking reference: ${reference}`,
    `Room: Room ${payload.roomNumber} (${payload.roomType})`,
    `Check-in: ${payload.checkIn}`,
    `Check-out: ${payload.checkOut}`,
    `Nights: ${payload.nights}`,
    `Total paid: ${totalFormatted}`,
    "",
    "Check-in opens at 2:00 PM. Reach reception via chat if you need assistance.",
  ].join("\n");

  return { subject, html, text };
}

/** Renders the booking cancellation email (brand-styled HTML without images + plain text). */
export function renderBookingCancelledEmail(
  payload: BookingCancelledJobPayload,
): RenderedEmail {
  const reference = `BK-${payload.bookingId}`;
  const totalFormatted = formatPkr(payload.totalPrice);
  const subject = `Booking cancelled (${reference}) - Grand Hotel`;
  const refundStatus = payload.refunded ? "Refund initiated" : "No payment charged";

  const html = wrapEmailLayout({
    badgeText: "Cancelled",
    badgeBg: BRAND_COLORS.errorBg,
    badgeTextColor: BRAND_COLORS.errorText,
    heading: `Booking ${reference} cancelled`,
    intro: `Hello ${payload.guestName}, your reservation ${reference} has been cancelled.`,
    rows: [
      { label: "Booking reference", value: reference },
      { label: "Room", value: `Room ${payload.roomNumber} (${payload.roomType})` },
      { label: "Check-in", value: payload.checkIn },
      { label: "Check-out", value: payload.checkOut },
      { label: "Booking total", value: totalFormatted },
      { label: "Payment status", value: refundStatus },
    ],
    footerNote: "If you have any questions about this cancellation, please message reception.",
  });

  const text = [
    `Grand Hotel - Booking Cancelled (${reference})`,
    "",
    `Hello ${payload.guestName},`,
    `Your reservation ${reference} has been cancelled.`,
    "",
    `Booking reference: ${reference}`,
    `Room: Room ${payload.roomNumber} (${payload.roomType})`,
    `Check-in: ${payload.checkIn}`,
    `Check-out: ${payload.checkOut}`,
    `Booking total: ${totalFormatted}`,
    `Payment status: ${refundStatus}`,
    "",
    "If you have any questions about this cancellation, please message reception.",
  ].join("\n");

  return { subject, html, text };
}
