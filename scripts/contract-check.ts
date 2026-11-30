import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  bookingSchema,
  dateStringSchema,
  errorResponseSchema,
  idSchema,
  nonNegativeIntSchema,
  paginatedResponseSchema,
  paymentStatusSchema,
  roomDetailSchema,
  roomSchema,
  successResponseSchema,
  userSchema,
} from "@hotel/shared";
import { z } from "zod";

interface CheckRow {
  section: string;
  endpoint: string;
  expectedStatus: string;
  actualStatus: number | "-";
  result: "OK" | "FAIL" | "SKIP";
  note?: string;
}

const userEnvelopeSchema = successResponseSchema(z.object({ user: userSchema }));
const staffListEnvelopeSchema = paginatedResponseSchema(userSchema);
const roomsListEnvelopeSchema = paginatedResponseSchema(roomSchema);
const roomDetailEnvelopeSchema = successResponseSchema(roomDetailSchema);
const roomAvailabilityEnvelopeSchema = successResponseSchema(
  z.object({
    available: z.boolean(),
    nights: nonNegativeIntSchema,
    subtotal: nonNegativeIntSchema,
    taxAmount: nonNegativeIntSchema,
    totalPrice: nonNegativeIntSchema,
  }),
);
const bookingEnvelopeSchema = successResponseSchema(bookingSchema);
const bookingsListEnvelopeSchema = paginatedResponseSchema(bookingSchema);
const startPaymentEnvelopeSchema = successResponseSchema(
  z.object({
    paymentId: idSchema,
    amount: nonNegativeIntSchema,
    status: paymentStatusSchema,
  }),
);
const webhookEnvelopeSchema = successResponseSchema(z.object({ received: z.literal(true) }));
const salesReportEnvelopeSchema = successResponseSchema(
  z.object({
    from: dateStringSchema,
    to: dateStringSchema,
    totalRevenue: nonNegativeIntSchema,
    bookingCount: nonNegativeIntSchema,
    daily: z.array(
      z.object({
        date: dateStringSchema,
        revenue: nonNegativeIntSchema,
        bookings: nonNegativeIntSchema,
      }),
    ),
  }),
);
const occupancyReportEnvelopeSchema = successResponseSchema(
  z.object({
    from: dateStringSchema,
    to: dateStringSchema,
    occupancyRate: z.number(),
    roomNights: nonNegativeIntSchema,
    availableRoomNights: nonNegativeIntSchema,
    daily: z.array(
      z.object({
        date: dateStringSchema,
        occupiedRooms: nonNegativeIntSchema,
        rate: z.number(),
      }),
    ),
  }),
);

function loadDotEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

type CookieJar = Record<string, string>;

function parseSetCookies(headers: Headers): CookieJar {
  const updated: CookieJar = {};
  const rawCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const raw of rawCookies) {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) {
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      updated[name] = val;
    }
  }
  return updated;
}

function formatCookieHeader(jar: CookieJar): string {
  return Object.entries(jar)
    .filter(([, value]) => value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function addDays(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function requestJson(
  baseUrl: string,
  origin: string,
  apiPath: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    jar?: CookieJar;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = {
    Origin: origin,
    ...(options.headers ?? {}),
  };

  let bodyPayload: string | undefined;
  if (options.rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyPayload = options.rawBody;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyPayload = JSON.stringify(options.body);
  }

  if (options.jar) {
    const cookie = formatCookieHeader(options.jar);
    if (cookie) {
      headers.Cookie = cookie;
    }
  }

  const response = await fetch(`${baseUrl}${apiPath}`, {
    method: options.method ?? "GET",
    headers,
    body: bodyPayload,
  });

  if (options.jar) {
    const setCookies = parseSetCookies(response.headers);
    for (const [k, v] of Object.entries(setCookies)) {
      if (v === "") {
        delete options.jar[k];
      } else {
        options.jar[k] = v;
      }
    }
  }

  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }

  return { status: response.status, json };
}

function printTable(rows: CheckRow[]): void {
  const cols = {
    section: Math.max(7, ...rows.map((r) => r.section.length)),
    endpoint: Math.max(8, ...rows.map((r) => r.endpoint.length)),
    expected: Math.max(8, ...rows.map((r) => r.expectedStatus.length)),
    actual: Math.max(6, ...rows.map((r) => String(r.actualStatus).length)),
    result: 6,
  };

  const pad = (val: string, len: number) => val.padEnd(len, " ");
  const header = `${pad("Section", cols.section)} | ${pad("Endpoint", cols.endpoint)} | ${pad("Expected", cols.expected)} | ${pad("Actual", cols.actual)} | ${pad("Result", cols.result)} | Note`;
  console.log(header);
  console.log("-".repeat(header.length + 12));

  for (const row of rows) {
    console.log(
      `${pad(row.section, cols.section)} | ${pad(row.endpoint, cols.endpoint)} | ${pad(row.expectedStatus, cols.expected)} | ${pad(String(row.actualStatus), cols.actual)} | ${pad(row.result, cols.result)} | ${row.note ?? ""}`,
    );
  }
}

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const gatewayPort = process.env.GATEWAY_PORT?.trim() || "8080";
  const gatewayOrigin = (
    process.env.CONTRACT_CHECK_ORIGIN?.trim() || `http://localhost:${gatewayPort}`
  ).replace(/\/+$/, "");
  const apiBase = `${gatewayOrigin}/api/v1`;
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim() || "";

  const rows: CheckRow[] = [];

  async function runCheck<T extends z.ZodType>(
    section: string,
    endpoint: string,
    expectedStatuses: number | number[],
    schema: T | null,
    fn: () => Promise<{ status: number; json: unknown }>,
  ): Promise<{ status: number; data: z.infer<T> | null }> {
    const allowed = Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses];
    const expectedLabel = allowed.join("/");

    try {
      const res = await fn();
      if (!allowed.includes(res.status)) {
        rows.push({
          section,
          endpoint,
          expectedStatus: expectedLabel,
          actualStatus: res.status,
          result: "FAIL",
          note: `Unexpected status ${res.status}`,
        });
        return { status: res.status, data: null };
      }

      if (schema) {
        const parsed = schema.safeParse(res.json);
        if (!parsed.success) {
          rows.push({
            section,
            endpoint,
            expectedStatus: expectedLabel,
            actualStatus: res.status,
            result: "FAIL",
            note: `Zod mismatch: ${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message}`,
          });
          return { status: res.status, data: null };
        }
        rows.push({
          section,
          endpoint,
          expectedStatus: expectedLabel,
          actualStatus: res.status,
          result: "OK",
        });
        return { status: res.status, data: parsed.data };
      }

      rows.push({
        section,
        endpoint,
        expectedStatus: expectedLabel,
        actualStatus: res.status,
        result: "OK",
      });
      return { status: res.status, data: null };
    } catch (error) {
      rows.push({
        section,
        endpoint,
        expectedStatus: expectedLabel,
        actualStatus: "-",
        result: "FAIL",
        note: error instanceof Error ? error.message : "Request failed",
      });
      return { status: 0, data: null };
    }
  }

  const guestJar: CookieJar = {};
  const staffJar: CookieJar = {};
  const adminJar: CookieJar = {};
  const tempGuestJar: CookieJar = {};

  // --- Section 3: Auth Service ---
  const uniqueEmail = `contract.${Date.now()}@example.com`;
  await runCheck("Auth", "POST /auth/register", 201, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/register", {
      method: "POST",
      body: { name: "Contract Check", email: uniqueEmail, password: "Passw0rd!123" },
    }),
  );

  await runCheck("Auth", "POST /auth/register (409 EMAIL_TAKEN)", 409, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/register", {
      method: "POST",
      body: { name: "Contract Check", email: uniqueEmail, password: "Passw0rd!123" },
    }),
  );

  await runCheck("Auth", "POST /auth/login (401 bad password)", 401, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/login", {
      method: "POST",
      body: { email: "guest@example.com", password: "WrongPassword123" },
    }),
  );

  await runCheck("Auth", "POST /auth/login (guest)", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/login", {
      method: "POST",
      body: { email: "guest@example.com", password: "Passw0rd!123" },
      jar: guestJar,
    }),
  );

  await runCheck("Auth", "POST /auth/login (staff)", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/login", {
      method: "POST",
      body: { email: "staff@example.com", password: "Passw0rd!123" },
      jar: staffJar,
    }),
  );

  await runCheck("Auth", "POST /auth/login (admin)", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/login", {
      method: "POST",
      body: { email: "admin@example.com", password: "Passw0rd!123" },
      jar: adminJar,
    }),
  );

  await runCheck("Auth", "GET /auth/me (401 unauthenticated)", 401, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/me"),
  );

  await runCheck("Auth", "GET /auth/me", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/me", { jar: guestJar }),
  );

  await runCheck("Auth", "POST /auth/refresh", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/refresh", { method: "POST", jar: guestJar }),
  );

  await runCheck("Auth", "GET /auth/staff (403 guest)", 403, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/staff", { jar: guestJar }),
  );

  await runCheck("Auth", "GET /auth/staff (admin)", 200, staffListEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/staff?page=1&limit=10", { jar: adminJar }),
  );

  const staffEmail = `contract.staff.${Date.now()}@example.com`;
  const createdStaff = await runCheck("Auth", "POST /auth/staff", 201, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/staff", {
      method: "POST",
      body: { name: "Contract Staff", email: staffEmail, password: "Passw0rd!123" },
      jar: adminJar,
    }),
  );

  if (createdStaff.data) {
    const staffId = createdStaff.data.data.user.id;
    await runCheck("Auth", `DELETE /auth/staff/${staffId}`, 204, null, () =>
      requestJson(apiBase, gatewayOrigin, `/auth/staff/${staffId}`, {
        method: "DELETE",
        jar: adminJar,
      }),
    );
  }

  await runCheck("Auth", "POST /auth/login (temp user for logout)", 200, userEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/login", {
      method: "POST",
      body: { email: uniqueEmail, password: "Passw0rd!123" },
      jar: tempGuestJar,
    }),
  );

  await runCheck("Auth", "POST /auth/logout", 204, null, () =>
    requestJson(apiBase, gatewayOrigin, "/auth/logout", { method: "POST", jar: tempGuestJar }),
  );

  // --- Section 4: Room Service ---
  const checkIn = addDays(40);
  const checkOut = addDays(42);

  const roomsRes = await runCheck("Rooms", "GET /rooms", 200, roomsListEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, `/rooms?page=1&limit=12&checkIn=${checkIn}&checkOut=${checkOut}`),
  );

  const seedRoomId = roomsRes.data?.data[0]?.id ?? 1;

  await runCheck("Rooms", `GET /rooms/${seedRoomId}`, 200, roomDetailEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, `/rooms/${seedRoomId}`),
  );

  await runCheck("Rooms", "GET /rooms/999999 (404 NOT_FOUND)", 404, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/rooms/999999"),
  );

  await runCheck("Rooms", `GET /rooms/${seedRoomId}/availability`, 200, roomAvailabilityEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, `/rooms/${seedRoomId}/availability?checkIn=${checkIn}&checkOut=${checkOut}`),
  );

  const tempRoomNumber = `C${String(Date.now()).slice(-4)}`;
  const createdRoom = await runCheck("Rooms", "POST /rooms", 201, roomDetailEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/rooms", {
      method: "POST",
      body: {
        number: tempRoomNumber,
        type: "Deluxe",
        pricePerNight: 16000,
        capacity: 2,
        facilities: ["Wi-Fi", "AC"],
        description: "Temporary room created by contract-check.",
      },
      jar: adminJar,
    }),
  );

  await runCheck("Rooms", "POST /rooms (409 ROOM_NUMBER_TAKEN)", 409, errorResponseSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/rooms", {
      method: "POST",
      body: {
        number: tempRoomNumber,
        type: "Deluxe",
        pricePerNight: 16000,
        capacity: 2,
        facilities: ["Wi-Fi"],
        description: "Duplicate room number check.",
      },
      jar: adminJar,
    }),
  );

  const tempRoomId = createdRoom.data?.data.id;
  if (tempRoomId) {
    await runCheck("Rooms", `PATCH /rooms/${tempRoomId}`, 200, roomDetailEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/rooms/${tempRoomId}`, {
        method: "PATCH",
        body: { pricePerNight: 17000 },
        jar: adminJar,
      }),
    );
  }

  for (const imageEndpoint of [
    "POST /rooms/:id/images/upload-url",
    "POST /rooms/:id/images",
    "PATCH /rooms/:id/images/:imageId",
    "DELETE /rooms/:id/images/:imageId",
  ]) {
    rows.push({
      section: "Rooms",
      endpoint: imageEndpoint,
      expectedStatus: "Phase 7",
      actualStatus: "-",
      result: "SKIP",
      note: "Image upload routes scheduled for Phase 7",
    });
  }

  // --- Section 5: Booking Service ---
  const targetRoomId = tempRoomId ?? seedRoomId;
  const idemKey = crypto.randomUUID();

  const createdBooking = await runCheck("Bookings", "POST /bookings", 201, bookingEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/bookings", {
      method: "POST",
      body: { roomId: targetRoomId, checkIn, checkOut, guests: 1 },
      jar: guestJar,
      headers: { "Idempotency-Key": idemKey },
    }),
  );

  await runCheck("Bookings", "POST /bookings (idempotent replay)", 200, bookingEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/bookings", {
      method: "POST",
      body: { roomId: targetRoomId, checkIn, checkOut, guests: 1 },
      jar: guestJar,
      headers: { "Idempotency-Key": idemKey },
    }),
  );

  await runCheck("Bookings", "GET /bookings/my", 200, bookingsListEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/bookings/my?page=1&limit=10", { jar: guestJar }),
  );

  const bookingId = createdBooking.data?.data.id;
  if (bookingId) {
    await runCheck("Bookings", `GET /bookings/${bookingId}`, 200, bookingEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${bookingId}`, { jar: guestJar }),
    );

    const paymentRes = await runCheck("Bookings", `POST /bookings/${bookingId}/pay`, 200, startPaymentEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${bookingId}/pay`, { method: "POST", jar: guestJar }),
    );

    const paymentId = paymentRes.data?.data.paymentId;
    if (paymentId) {
      if (webhookSecret) {
        const webhookPayload = JSON.stringify({
          paymentId,
          bookingId,
          status: "paid",
          providerRef: `cc-${Date.now()}`,
        });
        const sig = crypto.createHmac("sha256", webhookSecret).update(webhookPayload).digest("hex");
        await runCheck("Bookings", "POST /bookings/webhooks/payment", 200, webhookEnvelopeSchema, () =>
          requestJson(apiBase, gatewayOrigin, "/bookings/webhooks/payment", {
            method: "POST",
            rawBody: webhookPayload,
            headers: { "x-signature": sig },
          }),
        );

        await runCheck("Bookings", "POST /bookings/webhooks/payment (401 bad sig)", 401, errorResponseSchema, () =>
          requestJson(apiBase, gatewayOrigin, "/bookings/webhooks/payment", {
            method: "POST",
            rawBody: webhookPayload,
            headers: { "x-signature": "0000" },
          }),
        );
      }

      await runCheck("Bookings", `POST /bookings/dev/payments/${paymentId}/simulate`, 200, webhookEnvelopeSchema, () =>
        requestJson(apiBase, gatewayOrigin, `/bookings/dev/payments/${paymentId}/simulate`, {
          method: "POST",
          body: { status: "paid" },
          jar: guestJar,
        }),
      );
    }

    await runCheck("Bookings", "POST /bookings (409 ROOM_NOT_AVAILABLE)", 409, errorResponseSchema, () =>
      requestJson(apiBase, gatewayOrigin, "/bookings", {
        method: "POST",
        body: { roomId: targetRoomId, checkIn, checkOut, guests: 1 },
        jar: guestJar,
        headers: { "Idempotency-Key": crypto.randomUUID() },
      }),
    );

    await runCheck("Bookings", "GET /bookings (staff)", 200, bookingsListEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, "/bookings?page=1&limit=10", { jar: staffJar }),
    );

    await runCheck("Bookings", `PATCH /bookings/${bookingId}/status (checked_in)`, 200, bookingEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${bookingId}/status`, {
        method: "PATCH",
        body: { status: "checked_in" },
        jar: staffJar,
      }),
    );

    await runCheck("Bookings", `PATCH /bookings/${bookingId}/status (checked_out)`, 200, bookingEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${bookingId}/status`, {
        method: "PATCH",
        body: { status: "checked_out" },
        jar: staffJar,
      }),
    );

    await runCheck("Bookings", `PATCH /bookings/${bookingId}/cancel (409 INVALID_STATE)`, 409, errorResponseSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${bookingId}/cancel`, {
        method: "PATCH",
        jar: guestJar,
      }),
    );
  }

  // Create a second booking on a non-overlapping date to verify PATCH /bookings/:id/cancel 200
  const cancelCheckIn = addDays(45);
  const cancelCheckOut = addDays(46);
  const cancelTarget = await runCheck("Bookings", "POST /bookings (for cancel cleanup)", 201, bookingEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, "/bookings", {
      method: "POST",
      body: { roomId: targetRoomId, checkIn: cancelCheckIn, checkOut: cancelCheckOut, guests: 1 },
      jar: guestJar,
      headers: { "Idempotency-Key": crypto.randomUUID() },
    }),
  );

  if (cancelTarget.data) {
    const cancelId = cancelTarget.data.data.id;
    await runCheck("Bookings", `PATCH /bookings/${cancelId}/cancel`, 200, bookingEnvelopeSchema, () =>
      requestJson(apiBase, gatewayOrigin, `/bookings/${cancelId}/cancel`, {
        method: "PATCH",
        jar: guestJar,
      }),
    );
  }

  // Cleanup temp room
  if (tempRoomId) {
    await runCheck("Rooms", `DELETE /rooms/${tempRoomId}`, 204, null, () =>
      requestJson(apiBase, gatewayOrigin, `/rooms/${tempRoomId}`, {
        method: "DELETE",
        jar: adminJar,
      }),
    );
  }

  const from = addDays(-29);
  const to = addDays(0);
  await runCheck("Bookings", "GET /bookings/reports/sales", 200, salesReportEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, `/bookings/reports/sales?from=${from}&to=${to}`, { jar: adminJar }),
  );

  await runCheck("Bookings", "GET /bookings/reports/occupancy", 200, occupancyReportEnvelopeSchema, () =>
    requestJson(apiBase, gatewayOrigin, `/bookings/reports/occupancy?from=${from}&to=${to}`, { jar: adminJar }),
  );

  // Logout seed sessions
  await requestJson(apiBase, gatewayOrigin, "/auth/logout", { method: "POST", jar: guestJar });
  await requestJson(apiBase, gatewayOrigin, "/auth/logout", { method: "POST", jar: staffJar });
  await requestJson(apiBase, gatewayOrigin, "/auth/logout", { method: "POST", jar: adminJar });

  printTable(rows);

  const failed = rows.filter((r) => r.result === "FAIL");
  console.log(`\nSummary: ${rows.filter((r) => r.result === "OK").length} OK, ${failed.length} FAIL, ${rows.filter((r) => r.result === "SKIP").length} SKIP`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
