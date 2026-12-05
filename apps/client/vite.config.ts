import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const apiTarget = process.env.SENTINEL_API_INTERNAL_URL ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true
      }
    }
  }
});