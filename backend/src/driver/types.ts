/**
 * Types for the agent driver. Shapes mirror the REAL `claude` CLI
 * `--output-format stream-json` events (verified against CLI 2.1.220), kept
 * defensive because field sets vary across versions and subtypes.
 */

/** Token usage as reported by the CLI. */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export const EMPTY_USAGE: RunUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/** Per-model cost breakdown (from the result event's `modelUsage`). Feeds Eval/Model-router. */
export interface ModelUsage {
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * How the orchestrator should treat a finished run.
 * - ok         → gate it (the agent claims done).
 * - incomplete → hit max-turns/budget; retry with feedback, counts toward attempts.
 * - retryable  → provider/transport error (429/5xx/overload/crash); back off and retry.
 * - fatal      → auth/invalid/denied; do not retry blindly, escalate.
 */
export type Outcome = "ok" | "incomplete" | "retryable" | "fatal";

/** Normalized telemetry for one agent run — persisted to the `run` table. */
export interface RunTelemetry {
  outcome: Outcome;
  isError: boolean;
  subtype?: string;
  terminalReason?: string;
  apiErrorStatus: number | null;
  costUsd: number;
  /**
   * True when `costUsd` was derived from token counts because the run was killed before
   * it could report its own cost. Budgets still act on it — an estimate is far closer to
   * the truth than the zero this used to be — but anything shown to a human should say so.
   */
  costEstimated?: boolean;
  usage: RunUsage;
  modelUsage: ModelUsage[];
  numTurns: number;
  durationMs: number;
  sessionId?: string;
  resultText?: string;
  permissionDenials: unknown[];
  /** True if a rate_limit_event with status !== "allowed" was seen mid-stream. */
  rateLimited: boolean;
  /** The raw final result event, for auditing. */
  raw?: Record<string, unknown>;
}

/** A single parsed stream-json line (loose — we only read known fields). */
export interface StreamEvent {
  type?: string;
  subtype?: string;
  [k: string]: unknown;
}

export interface RunResult {
  telemetry: RunTelemetry;
  exitCode: number | null;
  /** Non-fatal parse/spawn notes (e.g. "no result event"). */
  notes: string[];
}
