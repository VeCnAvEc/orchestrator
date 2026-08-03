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

  // 1. Bank a verified result, whatever it cost.
  //
  // The agent finished and every gate stage passed: the work exists and is correct. The
  // money that bought it is ALREADY SPENT by the time this runs, so refusing to merge
  // saves nothing — it throws the result away and guarantees paying for the same work
  // again. This used to sit below the cap checks, and on one run it discarded four
  // green results worth $24.10, stalling the project behind a task that had in fact
  // succeeded three times.
  //
  // The caps below still do their job: they stop the NEXT attempt, and they stop a task
  // that has not produced anything acceptable.
  if (outcome === "ok" && gatePassed === true) {
    const over = taskSpentUsd >= budgets.maxUsdPerTask;
    return {
      action: "merge",
      reason: over
        ? `gate passed (over the task cap at $${taskSpentUsd.toFixed(4)} ≥ $${budgets.maxUsdPerTask}, but the work is done — merging it costs nothing)`
        : "gate passed",
      delayMs: 0,
    };
  }

  // 2. Hard budget stops — no further work is bought for this task.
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

  // 3. Fatal provider/auth error — never retry blindly; a human should look.
  if (outcome === "fatal") {
    return { action: "escalate", reason: "fatal run outcome (auth/invalid/denied)", delayMs: 0 };
  }

  // 4. The agent finished but the gate is red (or never ran).
  if (outcome === "ok") {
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
