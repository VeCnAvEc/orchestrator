import { describe, expect, it } from "vitest";
import { EMPTY_USAGE, Outcome, RunResult, RunTelemetry } from "../src/driver/types";
import { Worktree } from "../src/driver/worktree";
import { GateResult } from "../src/engine/gate";
import { AgentPort, GatePort, WorktreePort } from "../src/engine/ports";
import { executeTask } from "../src/engine/supervisor";
import { Budgets } from "../src/engine/types";

const budgets: Budgets = { maxAttempts: 3, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 };

function telemetry(outcome: Outcome, costUsd = 0.01): RunTelemetry {
  return {
    outcome,
    isError: outcome !== "ok",
    apiErrorStatus: null,
    costUsd,
    usage: { ...EMPTY_USAGE },
    modelUsage: [],
    numTurns: 3,
    durationMs: 1000,
    permissionDenials: [],
    rateLimited: false,
    resultText: outcome === "ok" ? "done" : "could not finish",
  };
}

const agentReturning = (outcome: Outcome): AgentPort => ({
  async run(): Promise<RunResult> {
    return { telemetry: telemetry(outcome), exitCode: 0, notes: [] };
  },
});

const gateReturning = (passed: boolean): GatePort => ({
  async run(): Promise<GateResult> {
    return {
      passed,
      stages: [{ name: "test", passed, exitCode: passed ? 0 : 1, durationMs: 5, output: passed ? "ok" : "1 failing test" }],
      feedback: passed ? "" : 'Gate failed at "test" (exit 1):\n1 failing test',
    };
  },
});

class FakeWorktree implements WorktreePort {
  merged: string[] = [];
  destroyed: string[] = [];
  gateWasRun = false;
  async create(taskId: string): Promise<Worktree> {
    return { taskId, branch: `task/${taskId}`, path: `/tmp/wt/${taskId}`, base: "main" };
  }
  async merge(wt: Worktree): Promise<void> {
    this.merged.push(wt.taskId);
  }
  async destroy(wt: Worktree): Promise<void> {
    this.destroyed.push(wt.taskId);
  }
}

function input(
  outcome: Outcome,
  gatePassed: boolean | null,
  priorAttempts: number,
  wt: FakeWorktree,
) {
  return {
    task: { id: "t1", role: "backend", priorAttempts },
    prompt: "do it",
    model: "sonnet",
    budgets,
    taskSpentUsd: 0,
    projectSpentUsd: 0,
    projectBudgetUsd: 25,
    ports: {
      agent: agentReturning(outcome),
      gate: gatePassed === null ? gateReturning(true) : gateReturning(gatePassed),
      worktree: wt,
    },
  };
}

describe("executeTask", () => {
  it("merges on success + passing gate", async () => {
    const wt = new FakeWorktree();
    const res = await executeTask(input("ok", true, 0, wt));
    expect(res.decision.action).toBe("merge");
    expect(res.merged).toBe(true);
    expect(wt.merged).toEqual(["t1"]);
    // The worktree is torn down after the merge too — the work lives in the merge commit.
    expect(wt.destroyed).toEqual(["t1"]);
    expect(res.feedback).toBe("");
    expect(res.attempt).toBe(1);
  });

  it("fails with feedback when the gate keeps failing at the attempt cap", async () => {
    const wt = new FakeWorktree();
    // priorAttempts = 2 → this is attempt 3 = maxAttempts
    const res = await executeTask(input("ok", false, 2, wt));
    expect(res.decision.action).toBe("fail");
    expect(res.merged).toBe(false);
    expect(wt.destroyed).toEqual(["t1"]);
    expect(res.feedback).toMatch(/1 failing test/);
    expect(res.gate?.passed).toBe(false);
  });

  it("retries a gate failure below the cap and throws away the worktree", async () => {
    const wt = new FakeWorktree();
    const res = await executeTask(input("ok", false, 0, wt));
    expect(res.decision.action).toBe("retry");
    expect(res.decision.delayMs).toBeGreaterThan(0);
    expect(wt.merged).toEqual([]);
    expect(wt.destroyed).toEqual(["t1"]);
  });

  it("does not run the gate when the agent crashed (retryable)", async () => {
    const wt = new FakeWorktree();
    const res = await executeTask(input("retryable", null, 0, wt));
    expect(res.gate).toBeNull();
    expect(res.decision.action).toBe("retry");
    expect(wt.destroyed).toEqual(["t1"]);
  });
});
