import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Type errors must fail the build — hidden type errors shipped a broken
  // bundle once already (audit, build §3). Run `tsc --noEmit` locally too.
  typescript: {
    ignoreBuildErrors: false,
  },
  reactStrictMode: true,
};

export default nextConfig;
