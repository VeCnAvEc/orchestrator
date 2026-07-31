import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { API_URL, WEB_PORT } from "./root-env";

// Proxy API + socket.io to the NestJS backend so the app uses relative URLs.
// The backend's address comes from the repo-root .env (API_PORT) — one source of truth.
export default defineConfig({
  plugins: [react()],
  server: {
    port: WEB_PORT,
    proxy: {
      "/api": { target: API_URL, changeOrigin: true },
      "/socket.io": { target: API_URL, ws: true },
    },
  },
});
