import { RunTelemetry } from "../driver/types";
import { GateResult } from "./gate";
import { decide, PolicyDecision } from "./policy";
import { AgentPort, GatePort, WorktreePort } from "./ports";
import { Budgets } from "./types";

/**
 * Executes ONE attempt of a task, end-to-end:
 *   worktree → agent run → gate (only if the agent finished cleanly) → policy →
 *   merge or destroy the worktree.
 *
 * It performs no persistence itself — it returns an `ExecuteResult` describing what
 * happened and what the caller (the queue worker) should record and do next. This
 * keeps the demo-critical control flow pure and unit-testable.
 */

export interface ExecuteTaskInput {
  task: {
    id: string;
    role: string;
    /** Attempts already made BEFORE this one. */
    priorAttempts: number;
  };
  prompt: string;
  model?: string;
  budgets: Budgets;
  /** Spend before this run, in USD. */
  taskSpentUsd: number;
  projectSpentUsd: number;
  projectBudgetUsd: number;
  ports: {
    agent: AgentPort;
    gate: GatePort;
    worktree: WorktreePort;
  };
}

export interface ExecuteResult {
  telemetry: RunTelemetry;
  gate: GateResult | null;
  decision: PolicyDecision;
  merged: boolean;
  /** The attempt number this run represents (1-based). */
  attempt: number;
  branch: string | null;
  /** The feedback to store for the next attempt / for a human (empty on merge). */
  feedback: string;
}

export async function executeTask(input: ExecuteTaskInput): Promise<ExecuteResult> {
  const attempt = input.task.priorAttempts + 1;
  const wt = await input.ports.worktree.create(input.task.id);

  let telemetry: RunTelemetry;
  let gate: GateResult | null = null;

  try {
    const run = await input.ports.agent.run({
      cwd: wt.path,
      prompt: input.prompt,
      model: input.model,
      maxTurns: input.budgets.maxTurns,
      timeoutMs: input.budgets.maxMinutesPerRun * 60_000,
    });
    telemetry = run.telemetry;

    // Only gate a run the agent actually finished — no point gating a crashed run.
    if (telemetry.outcome === "ok") {
      gate = await input.ports.gate.run(wt.path);
    }

    const runCostUsd = telemetry.costUsd;
    const decision = decide({
      outcome: telemetry.outcome,
      gatePassed: gate ? gate.passed : null,
      attempts: attempt,
      budgets: input.budgets,
      taskSpentUsd: input.taskSpentUsd + runCostUsd,
      projectSpentUsd: input.projectSpentUsd + runCostUsd,
      projectBudgetUsd: input.projectBudgetUsd,
    });

    let merged = false;
    if (decision.action === "merge") {
      await input.ports.worktree.merge(wt);
      merged = true;
    }
    // Either way the worktree is disposable afterwards: merged work lives in the merge
    // commit on base, rejected work is thrown away. Leaving it would leak a checkout
    // (and a branch) per attempt for the life of the daemon.
    await input.ports.worktree.destroy(wt);

    const feedback = merged
      ? ""
      : buildFeedback(decision, gate, telemetry);

    return {
      telemetry,
      gate,
      decision,
      merged,
      attempt,
      branch: wt.branch,
      feedback,
    };
  } catch (err) {
    // Any unexpected failure: never leak a worktree.
    await input.ports.worktree.destroy(wt).catch(() => undefined);
    throw err;
  }
}

/** Compose the feedback stored on the task for the next attempt / for a human. */
function buildFeedback(
  decision: PolicyDecision,
  gate: GateResult | null,
  telemetry: RunTelemetry,
): string {
  const parts = [`[${decision.action}] ${decision.reason}`];
  if (gate && !gate.passed) parts.push(gate.feedback);
  if (telemetry.resultText && telemetry.outcome !== "ok") {
    parts.push(`agent said: ${telemetry.resultText.slice(0, 500)}`);
  }
  return parts.join("\n\n");
}
