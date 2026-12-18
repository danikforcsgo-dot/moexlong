import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Type errors must fail the build — hidden type errors shipped a broken
  // bundle once already (audit, build §3). Run `tsc --noEmit` locally too.
  typescript: {
    ignoreBuildErrors: false,
  },
  reactStrictMode: true,
  // Базовые security-заголовки (кликджекинг/сниффинг MIME/referrer)
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
