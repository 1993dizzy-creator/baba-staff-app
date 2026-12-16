import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

const nextConfig = (phase: string): NextConfig => ({
  typescript: {
    tsconfigPath: phase === PHASE_PRODUCTION_BUILD ? "tsconfig.build.json" : "tsconfig.json",
  },
  devIndicators: false,
  async headers() {
    return [
      {
        // 01-B push worker: always revalidated so a fixed worker reaches devices promptly.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/attendance/overview",
        destination: "/admin/payroll/attendance",
        permanent: false,
      },
      {
        source: "/attendance/overview/:path*",
        destination: "/admin/payroll/attendance/:path*",
        permanent: false,
      },
    ];
  },
});

export default nextConfig;
