import crypto from "node:crypto";

const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;

/** Computes the lowercase hex HMAC-SHA256 digest for a raw webhook payload buffer. */
export function signWebhookPayload(rawBody: Buffer, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** Constant-time verification of a hex `x-signature` header against the raw body HMAC-SHA256. */
export function verifyWebhookSignature(
  rawBody: Buffer,
  providedSignature: string | undefined,
  secret: string,
): boolean {
  if (!providedSignature) {
    return false;
  }

  const normalized = providedSignature.trim().toLowerCase();
  if (!HEX_SHA256_REGEX.test(normalized)) {
    return false;
  }

  const expected = signWebhookPayload(rawBody, secret);
  const providedBuf = Buffer.from(normalized, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
