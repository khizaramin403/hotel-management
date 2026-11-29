import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

type WebhookStatus = "paid" | "failed";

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

function parseArgs(): { paymentId: number; status: WebhookStatus } {
  const paymentIdArg = process.argv[2]?.trim();
  const statusArg = (process.argv[3] ?? "paid").trim().toLowerCase();

  const paymentId = Number(paymentIdArg);
  if (!paymentIdArg || !Number.isInteger(paymentId) || paymentId <= 0) {
    console.error("Usage: pnpm fake:payment <paymentId> [paid|failed]");
    process.exit(1);
  }

  if (statusArg !== "paid" && statusArg !== "failed") {
    console.error("Status must be 'paid' or 'failed'");
    process.exit(1);
  }

  return { paymentId, status: statusArg };
}

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const { paymentId, status } = parseArgs();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim();

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  if (!webhookSecret) {
    throw new Error("PAYMENT_WEBHOOK_SECRET is required");
  }

  const gatewayPort = process.env.GATEWAY_PORT?.trim() || "8080";
  const gatewayUrl = (process.env.GATEWAY_URL?.trim() || `http://127.0.0.1:${gatewayPort}`).replace(
    /\/+$/,
    "",
  );

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  let bookingId: number;
  try {
    const result = await pool.query<{ booking_id: number }>(
      `SELECT booking_id FROM bookings.payments WHERE id = $1 LIMIT 1`,
      [paymentId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`Payment id=${paymentId} not found`);
    }
    bookingId = row.booking_id;
  } finally {
    await pool.end();
  }

  const rawBody = JSON.stringify({
    paymentId,
    bookingId,
    status,
    providerRef: `cli_${paymentId}_${Date.now()}`,
  });
  const signature = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody, "utf8")
    .digest("hex");

  const targetUrl = `${gatewayUrl}/api/v1/bookings/webhooks/payment`;
  const response = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-signature": signature,
    },
    body: rawBody,
  });

  const text = await response.text();
  console.log(`POST ${targetUrl} -> HTTP ${response.status}`);
  console.log(text);

  if (!response.ok) {
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error("Fake payment failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
