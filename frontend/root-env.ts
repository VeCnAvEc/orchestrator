import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads the repo-root `.env` so the dev server and the e2e runner talk to the API on
 * whatever port the backend was configured with (API_PORT). Config lives in one file
 * for the whole stack — no second copy of the port here.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function rootEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const raw of readFileSync(resolve(ROOT, ".env"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      out[line.slice(0, eq).trim()] = line
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/\s+#.*$/, "")
        .trim();
    }
  } catch {
    /* no .env — defaults below apply */
  }
  return out;
}

const env = { ...rootEnv(), ...process.env } as Record<string, string | undefined>;

export const API_PORT = Number(env.API_PORT ?? 3000);
export const API_URL = env.API_URL ?? `http://localhost:${API_PORT}`;
export const WEB_PORT = Number(env.WEB_PORT ?? 5173);
