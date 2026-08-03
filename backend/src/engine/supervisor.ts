import { RunTelemetry } from "../driver/types";
import { GateResult } from "./gate";
import { HumanRequest, parseHumanRequest } from "./human";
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
  /** True when the branch was kept (cut off or stopped by a budget) — work survives. */
  preserved: boolean;
  /**
   * Set when the agent ended by escalating: it hit something only a human can do (#14).
   * The caller parks the task for the operator instead of retrying or failing it.
   */
  humanRequest: HumanRequest | null;
  /** The feedback to store for the next attempt / for a human (empty on merge). */
  feedback: string;
}

export async function executeTask(input: ExecuteTaskInput): Promise<ExecuteResult> {
  const attempt = input.task.priorAttempts + 1;
  const wt = await input.ports.worktree.create(input.task.id);
  // Mark the checkout as occupied for as long as this attempt runs, so a second attempt of
  // the same task — after a crash or a hard kill left this one orphaned — takes a fresh
  // path instead of deleting the directory this agent is writing into.
  const release = input.ports.worktree.hold?.(wt) ?? (() => undefined);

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

    // The agent may have ended by handing the task to a human. That is neither a pass
    // nor a failure of its work, so it is read before the branch decision below.
    const humanRequest =
      decision.action === "merge" ? null : parseHumanRequest(telemetry.resultText);

    // The attempt is over; stop claiming the checkout before anything moves it.
    release();

    let merged = false;
    if (decision.action === "merge") {
      await input.ports.worktree.merge(wt);
      merged = true;
    }

    // The checkout always goes away — leaving it would leak one per attempt. What
    // happens to the BRANCH depends on why the attempt ended:
    //  - merged            → the work is on base; the branch has served its purpose.
    //  - judged wrong      → destroy it, the next attempt starts clean with feedback.
    //  - cut off mid-work  → KEEP it (turn cap, timeout, an operator stop). The agent's
    //    commits are real progress; throwing them away means the retry redoes the same
    //    work, hits the same cap, and burns the task's budget without ever being gated.
    const cutOff = !merged && telemetry.outcome === "incomplete";
    // A money cap is also not a judgement on the work: keep the branch so raising the
    // cap (or a human finishing it by hand) does not start from zero. Same for an
    // escalation — whatever the agent managed before the wall waits on the branch for
    // the human to unblock it.
    const preserve = cutOff || (!merged && decision.budgetStop === true) || humanRequest !== null;
    if (preserve && input.ports.worktree.discard) await input.ports.worktree.discard(wt);
    else await input.ports.worktree.destroy(wt);

    const feedback = merged ? "" : buildFeedback(decision, gate, telemetry, cutOff);

    return {
      telemetry,
      gate,
      decision,
      merged,
      attempt,
      branch: wt.branch,
      preserved: preserve,
      humanRequest,
      feedback,
    };
  } catch (err) {
    // Any unexpected failure: never leak a worktree — or a claim on one.
    release();
    await input.ports.worktree.destroy(wt).catch(() => undefined);
    throw err;
  }
}

/** Compose the feedback stored on the task for the next attempt / for a human. */
function buildFeedback(
  decision: PolicyDecision,
  gate: GateResult | null,
  telemetry: RunTelemetry,
  cutOff = false,
): string {
  const parts = [`[${decision.action}] ${decision.reason}`];
  if (cutOff) {
    parts.push(
      "Your previous attempt was cut off before it finished " +
        `(${telemetry.terminalReason ?? "turn or time limit"}). Whatever you committed is ` +
        "already on this branch — check `git log` and continue from there instead of starting over. " +
        "Commit as you go, in small steps, so progress survives the next cut-off.",
    );
  }
  if (gate && !gate.passed) parts.push(gate.feedback);
  if (telemetry.resultText && telemetry.outcome !== "ok") {
    parts.push(`agent said: ${telemetry.resultText.slice(0, 500)}`);
  }
  return parts.join("\n\n");
}
