import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Next standalone copies symlinks on Windows. Docker builds on Linux still get
  // the compact standalone server, while local Windows development stays portable.
  // Browser requests use the same-origin /api proxy. The proxy reads the private
  // SENTINEL_API_INTERNAL_URL value only on the server at request time.
  ...(process.platform === "win32" ? {} : { output: "standalone" })
};

export default nextConfig;
