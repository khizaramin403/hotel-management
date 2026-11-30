import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "172.27.176.1",
    "172.*.*.*",
    "192.168.*.*",
    "10.*.*.*",
  ],
  experimental: {
    optimizePackageImports: ["antd", "@ant-design/icons", "recharts"],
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

export default nextConfig;
