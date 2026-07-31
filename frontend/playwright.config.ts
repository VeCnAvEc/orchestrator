import { defineConfig, devices } from "@playwright/test";
import { API_URL, WEB_PORT } from "./root-env";

/**
 * E2E config. Boots the NestJS API and the Vite app — or reuses them if already
 * running — then drives the live board in a real browser. Ports come from the
 * repo-root .env, so the suite follows the backend wherever it listens.
 */
const WEB_URL = `http://localhost:${WEB_PORT}`;

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 25_000 },
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: WEB_URL,
    trace: "on-first-retry",
    headless: true,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "npm --prefix ../backend run start:api",
      url: `${API_URL}/api/projects`,
      reuseExistingServer: true,
      timeout: 60_000,
    },
    {
      command: "npm run dev",
      url: WEB_URL,
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
