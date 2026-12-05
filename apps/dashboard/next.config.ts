import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The Docker image builds a compact standalone server (server.js). Cloudflare
  // Pages builds via @cloudflare/next-on-pages, which requires the default
  // (non-standalone) output. Opt in to standalone only for the Docker build.
  ...(process.env.NEXT_STANDALONE === "1" ? { output: "standalone" } : {})
};

export default nextConfig;
