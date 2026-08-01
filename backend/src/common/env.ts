import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Budgets } from "../engine/types";

/**
 * Configuration: a dependency-free `.env` loader + the typed config the API,
 * orchestrator and Telegram listener read. Three switches decide whether the process
 * runs as the zero-setup demo or as the production daemon:
 *
 *   STORE=memory|postgres    where state lives
 *   QUEUE=inline|bullmq      how attempts are scheduled (durable or in-process)
 *   RUNNER=sim|claude        who does the work (simulation or the real claude CLI)
 *
 * They are independent on purpose — e.g. Postgres + inline queue is a valid setup for
 * a single-node run, and sim + bullmq exercises the durable path without spending.
 */

const REPO_ROOT = resolve(__dirname, "../../..");

/** Parse a dotenv file. Values already present in process.env win (real env > file). */
export function loadDotenv(path = resolve(REPO_ROOT, ".env")): void {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return; // no .env — env vars / defaults carry the config
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip surrounding quotes, then a trailing inline comment on bare values.
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "").trim();
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const num = (v: string | undefined, dflt: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};

export type StoreMode = "memory" | "postgres";
export type QueueMode = "inline" | "bullmq";
export type RunnerMode = "sim" | "claude";
/**
 * Agent memory: off, the Postgres bi-temporal graph with lexical recall, or that plus
 * vector recall through Qdrant with locally computed embeddings. Memory needs a real
 * database, so it is forced off when STORE=memory.
 */
export type MemoryMode = "off" | "pg" | "hybrid";

export interface AppConfig {
  apiPort: number;
  webOrigins: string[];
  store: StoreMode;
  queue: QueueMode;
  runner: RunnerMode;
  databaseUrl: string;
  redisUrl: string;
  /** Absolute path to the dir holding target repos the orchestrator builds INTO. */
  workspaceDir: string;
  agentConcurrency: number;
  budgets: Budgets;
  maxUsdPerProject: number;
  claudeBin: string;
  defaultModel: string;
  /** Artificial per-attempt delay in sim mode so the live board is watchable (0 in tests). */
  simDelayMs: number;
  memory: MemoryMode;
  qdrantUrl: string;
  embeddingModel: string;
  /** Allow adopting an existing repo outside the workspace dir (brownfield mode). */
  allowExternalRepos: boolean;
  /**
   * How much of the gate each attempt runs. `diff` (default) narrows the test stage to
   * the tests related to the task branch's own changes and lets typecheck/lint reuse a
   * per-task cache; `full` re-runs everything every time. Both merge on the same
   * contract — `full` is the escape hatch when a repo's test selection misbehaves.
   */
  gateScope: "diff" | "full";
}

export function loadConfig(): AppConfig {
  loadDotenv();
  const e = process.env;
  const workspace = e.WORKSPACE_DIR ?? "./workspace";
  const store: StoreMode = e.STORE === "postgres" ? "postgres" : "memory";
  // Memory lives in Postgres; asking for it without a database is a config mistake,
  // not something to fail on — the loop just runs without memory.
  const memory: MemoryMode =
    store !== "postgres" ? "off" : e.MEMORY === "hybrid" ? "hybrid" : e.MEMORY === "pg" ? "pg" : "off";
  return {
    apiPort: num(e.API_PORT, 3000),
    webOrigins: (e.WEB_ORIGIN ?? "http://localhost:5173").split(",").map((s) => s.trim()).filter(Boolean),
    store,
    queue: e.QUEUE === "bullmq" ? "bullmq" : "inline",
    runner: e.RUNNER === "claude" ? "claude" : "sim",
    databaseUrl: e.DATABASE_URL ?? "postgres://bos:bos_dev_pw@localhost:5432/bos",
    redisUrl: e.REDIS_URL ?? "redis://localhost:6379",
    workspaceDir: resolve(REPO_ROOT, workspace),
    agentConcurrency: num(e.AGENT_CONCURRENCY, 2),
    budgets: {
      maxAttempts: num(e.MAX_ATTEMPTS, 6),
      maxTurns: num(e.MAX_TURNS, 40),
      maxUsdPerTask: num(e.MAX_USD_PER_TASK, 2),
      maxMinutesPerRun: num(e.MAX_MINUTES_PER_RUN, 20),
    },
    maxUsdPerProject: num(e.MAX_USD_PER_PROJECT, 25),
    claudeBin: e.CLAUDE_BIN ?? "claude",
    defaultModel: e.CLAUDE_DEFAULT_MODEL ?? "sonnet",
    simDelayMs: num(e.SIM_DELAY_MS, 600),
    memory,
    qdrantUrl: e.QDRANT_URL ?? "http://localhost:6333",
    embeddingModel: e.EMBEDDING_MODEL ?? "Xenova/all-MiniLM-L6-v2",
    allowExternalRepos: e.ALLOW_EXTERNAL_REPOS !== "false",
    gateScope: e.GATE_SCOPE === "full" ? "full" : "diff",
  };
}

/** Repo root — used to resolve `agents/` and the workspace dir. */
export const repoRoot = REPO_ROOT;
