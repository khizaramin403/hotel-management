function parseOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function uniqueSources(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }
  return result;
}

export interface WebCspOptions {
  nodeEnv?: string;
  s3Endpoint?: string;
  imageBaseUrl?: string;
  socketUrl?: string;
  apiUrl?: string;
  sentryDsn?: string;
}

/**
 * Builds the Content-Security-Policy header for the Next.js web application.
 * Keeps `object-src 'none'`, `base-uri 'self'`, and `frame-ancestors 'self'` locked down
 * while allowing Ant Design inline styles, MinIO/S3 uploads, Socket.IO, WebRTC audio,
 * and the service worker.
 */
export function buildWebCspHeader(options: WebCspOptions = {}): string {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const isDev = nodeEnv !== "production";

  const s3Origin = parseOrigin(
    options.s3Endpoint ?? process.env.S3_ENDPOINT ?? process.env.NEXT_PUBLIC_S3_ENDPOINT,
  );
  const imageOrigin = parseOrigin(options.imageBaseUrl ?? process.env.NEXT_PUBLIC_IMAGE_BASE_URL);
  const socketOrigin = parseOrigin(options.socketUrl ?? process.env.NEXT_PUBLIC_SOCKET_URL);
  const apiOrigin = parseOrigin(options.apiUrl ?? process.env.NEXT_PUBLIC_API_URL);
  const sentryOrigin = parseOrigin(
    options.sentryDsn ?? process.env.NEXT_PUBLIC_SENTRY_DSN ?? process.env.SENTRY_DSN,
  );

  const scriptSources = uniqueSources([
    "'self'",
    "'unsafe-inline'",
    isDev ? "'unsafe-eval'" : null,
  ]);
  const styleSources = ["'self'", "'unsafe-inline'"];
  const fontSources = ["'self'", "data:"];
  const imgSources = uniqueSources([
    "'self'",
    "data:",
    "blob:",
    "http://localhost:9000",
    "https://*.amazonaws.com",
    s3Origin,
    imageOrigin,
  ]);
  const connectSources = uniqueSources([
    "'self'",
    "ws:",
    "wss:",
    "http://localhost:8080",
    "http://localhost:9000",
    "https://*.amazonaws.com",
    s3Origin,
    socketOrigin,
    apiOrigin,
    sentryOrigin,
  ]);

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    `style-src ${styleSources.join(" ")}`,
    `font-src ${fontSources.join(" ")}`,
    `img-src ${imgSources.join(" ")}`,
    `connect-src ${connectSources.join(" ")}`,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ];

  return directives.join("; ");
}

export interface SecurityHeaderEntry {
  key: string;
  value: string;
}

/**
 * Returns HTTP security headers applied by Next.js to all web routes.
 */
export function getWebSecurityHeaders(options: WebCspOptions = {}): SecurityHeaderEntry[] {
  return [
    {
      key: "Content-Security-Policy",
      value: buildWebCspHeader(options),
    },
    {
      key: "X-Content-Type-Options",
      value: "nosniff",
    },
    {
      key: "X-Frame-Options",
      value: "SAMEORIGIN",
    },
    {
      key: "Referrer-Policy",
      value: "strict-origin-when-cross-origin",
    },
    {
      key: "Permissions-Policy",
      value: "camera=(), geolocation=(), microphone=(self)",
    },
  ];
}
