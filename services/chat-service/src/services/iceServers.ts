import crypto from "node:crypto";

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServersConfig {
  turnSecret?: string;
  stunUrl?: string;
  turnUrl?: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}

const DEFAULT_STUN_URL = "stun:localhost:3478";
const DEFAULT_TURN_URL = "turn:localhost:3478";
const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_DEV_TURN_SECRET = "hotel_dev_turn_secret";

/** Builds STUN + time-limited HMAC-SHA1 TURN ICE server entries compatible with coturn `use-auth-secret`. */
export function buildIceServers(
  userId: number,
  config: IceServersConfig = {},
): IceServerEntry[] {
  const stunUrl = config.stunUrl?.trim() || process.env.STUN_URL?.trim() || DEFAULT_STUN_URL;
  const turnUrl = config.turnUrl?.trim() || process.env.TURN_URL?.trim() || DEFAULT_TURN_URL;
  const ttlSeconds = config.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const configuredSecret = config.turnSecret?.trim() || process.env.TURN_SECRET?.trim();
  if (!configuredSecret && process.env.NODE_ENV === "production") {
    throw new Error("TURN_SECRET must be configured in production");
  }
  const turnSecret = configuredSecret || DEFAULT_DEV_TURN_SECRET;
  const nowSeconds = config.nowSeconds ?? Math.floor(Date.now() / 1000);

  const expiresAt = nowSeconds + ttlSeconds;
  const username = `${expiresAt}:${userId}`;
  const credential = crypto.createHmac("sha1", turnSecret).update(username).digest("base64");

  return [
    { urls: stunUrl },
    {
      urls: [turnUrl, `${turnUrl}?transport=tcp`],
      username,
      credential,
    },
  ];
}
