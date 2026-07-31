import { Outcome } from "../driver/types";
import { Budgets } from "./types";

/**
 * Retry / budget policy — decides what happens to a task after one run + gate.
 * Pure function: given the run outcome, whether the gate passed, the attempt count,
 * and spend, it returns the next action. This is where "retry N times then fail with
 * feedback" and the budget caps live.
 */

export type PolicyAction = "merge" | "retry" | "fail" | "escalate";

export interface PolicyInput {
  outcome: Outcome; // driver classification: ok | incomplete | retryable | fatal
  gatePassed: boolean | null; // null = gate not run (agent didn't reach a gate)
  attempts: number; // attempts already made, INCLUDING the one just finished
  budgets: Budgets;
  taskSpentUsd: number;
  projectSpentUsd: number;
  projectBudgetUsd: number; // 0 = unlimited
}

export interface PolicyDecision {
  action: PolicyAction;
  reason: string;
  /** For retry: backoff before requeue. */
  delayMs: number;
  /**
   * True when the task was stopped by a money cap rather than judged wrong. The work
   * done so far is kept (branch preserved) and reported, because raising the cap and
   * continuing must not mean paying for the same work twice.
   */
  budgetStop?: boolean;
}

const BASE_BACKOFF_MS = 2000;

function backoff(attempts: number): number {
  // Exponential with a ceiling, so a flaky provider doesn't wait forever.
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), 60_000);
}

export function decide(input: PolicyInput): PolicyDecision {
  const {
    outcome,
    gatePassed,
    attempts,
    budgets,
    taskSpentUsd,
    projectSpentUsd,
    projectBudgetUsd,
  } = input;

  const atCap = attempts >= budgets.maxAttempts;

  // 1. Hard budget stops — these override everything (cost is non-negotiable).
  if (taskSpentUsd >= budgets.maxUsdPerTask) {
    return {
      action: "fail",
      reason: `task budget exhausted ($${taskSpentUsd.toFixed(4)} ≥ $${budgets.maxUsdPerTask})`,
      delayMs: 0,
      budgetStop: true,
    };
  }
  if (projectBudgetUsd > 0 && projectSpentUsd >= projectBudgetUsd) {
    return {
      action: "fail",
      reason: `project budget exhausted ($${projectSpentUsd.toFixed(4)} ≥ $${projectBudgetUsd})`,
      delayMs: 0,
      budgetStop: true,
    };
  }

  // 2. Fatal provider/auth error — never retry blindly; a human should look.
  if (outcome === "fatal") {
    return { action: "escalate", reason: "fatal run outcome (auth/invalid/denied)", delayMs: 0 };
  }

  // 3. Clean success → the gate is the arbiter.
  if (outcome === "ok") {
    if (gatePassed === true) {
      return { action: "merge", reason: "gate passed", delayMs: 0 };
    }
    // Agent finished but the gate is red (or never ran).
    const why = gatePassed === false ? "gate failed" : "no gate result";
    return atCap
      ? { action: "fail", reason: `${why}; retries exhausted (${attempts}/${budgets.maxAttempts})`, delayMs: 0 }
      : { action: "retry", reason: why, delayMs: backoff(attempts) };
  }

  // 4. incomplete (max-turns / timeout) or retryable (429/5xx/crash) → retry until cap.
  const label = outcome === "incomplete" ? "run incomplete (turns/timeout)" : "retryable provider error";
  return atCap
    ? { action: "fail", reason: `${label}; retries exhausted (${attempts}/${budgets.maxAttempts})`, delayMs: 0 }
    : { action: "retry", reason: label, delayMs: backoff(attempts) };
}
