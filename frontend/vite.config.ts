import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Proxy API + socket.io to the NestJS backend so the app uses relative URLs.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:3000", changeOrigin: true },
      "/socket.io": { target: "http://localhost:3000", ws: true },
    },
  },
});
