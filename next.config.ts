import type { NextConfig } from "next";

// Baseline security headers for localhost use.
// TODO(security): add a strict nonce-based Content-Security-Policy and user auth
// before deploying Sidekick anywhere beyond localhost on a single workstation.
const nextConfig: NextConfig = {
  serverExternalPackages: ['node:sqlite'],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "camera=(), geolocation=(), payment=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
