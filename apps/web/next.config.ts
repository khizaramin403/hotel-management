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
};

export default nextConfig;
