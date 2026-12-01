import { execSync } from "node:child_process";
import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";
import type { RemotePattern } from "next/dist/shared/lib/image-config";
import { getWebSecurityHeaders } from "./src/lib/csp";

function resolveGitRelease(): string | undefined {
  const fromEnv =
    process.env.SENTRY_RELEASE?.trim() ||
    process.env.NEXT_PUBLIC_SENTRY_RELEASE?.trim() ||
    process.env.GIT_SHA?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  try {
    const sha = execSync("git rev-parse --short HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

const sentryRelease = resolveGitRelease();

function buildRemotePatterns(): RemotePattern[] {
  const patterns: RemotePattern[] = [
    {
      protocol: "http",
      hostname: "localhost",
      port: "9000",
      pathname: "/**",
    },
    {
      protocol: "http",
      hostname: "127.0.0.1",
      port: "9000",
      pathname: "/**",
    },
    {
      protocol: "https",
      hostname: "**.amazonaws.com",
      pathname: "/**",
    },
  ];

  const seen = new Set(
    patterns.map((item) => `${item.protocol ?? ""}:${item.hostname}:${item.port ?? ""}`),
  );

  for (const rawUrl of [process.env.S3_ENDPOINT, process.env.NEXT_PUBLIC_IMAGE_BASE_URL]) {
    const trimmed = rawUrl?.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
      continue;
    }

    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol === "https:" ? "https" : "http";
      const key = `${protocol}:${parsed.hostname}:${parsed.port}`;
      if (!seen.has(key)) {
        seen.add(key);
        patterns.push({
          protocol,
          hostname: parsed.hostname,
          ...(parsed.port ? { port: parsed.port } : {}),
          pathname: "/**",
        });
      }
    } catch {
      // Ignore invalid optional URL overrides.
    }
  }

  return patterns;
}

const nextConfig: NextConfig = {
  ...(process.env.NEXT_OUTPUT_STANDALONE === "true" ? { output: "standalone" as const } : {}),
  ...(sentryRelease
    ? {
        env: {
          NEXT_PUBLIC_SENTRY_RELEASE: sentryRelease,
          SENTRY_RELEASE: sentryRelease,
        },
      }
    : {}),
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "172.27.176.1",
    "172.*.*.*",
    "192.168.*.*",
    "10.*.*.*",
  ],
  images: {
    remotePatterns: buildRemotePatterns(),
    dangerouslyAllowLocalIP: process.env.NODE_ENV !== "production",
  },
  experimental: {
    optimizePackageImports: ["antd", "@ant-design/icons", "recharts"],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: getWebSecurityHeaders(),
      },
    ];
  },
  async rewrites() {
    const gatewayUrl = (process.env.GATEWAY_URL?.trim() || "http://localhost:8080").replace(
      /\/+$/,
      "",
    );
    return [
      {
        source: "/api/v1/:path*",
        destination: `${gatewayUrl}/api/v1/:path*`,
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  silent: true,
  sourcemaps: {
    disable: !process.env.SENTRY_AUTH_TOKEN,
  },
  ...(sentryRelease ? { release: { name: sentryRelease } } : {}),
});
