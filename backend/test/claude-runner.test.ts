import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAgent } from "../src/api/orchestrator/claude-runner";
import { executeTask } from "../src/engine/supervisor";
import { GatePort, WorktreePort } from "../src/engine/ports";
import { GateResult } from "../src/engine/gate";
import { Worktree } from "../src/driver/worktree";
import { Budgets } from "../src/engine/types";

const FAKE = resolve(__dirname, "fixtures/fake-claude.mjs");
const budgets: Budgets = { maxAttempts: 3, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 };

const passGate: GatePort = {
  async run(): Promise<GateResult> {
    return { passed: true, stages: [{ name: "test", passed: true, exitCode: 0, durationMs: 1, output: "" }], feedback: "" };
  },
};

class NoopWorktree implements WorktreePort {
  merged = 0;
  async create(taskId: string): Promise<Worktree> {
    return { taskId, branch: `task/${taskId}`, path: process.cwd(), base: "main" };
  }
  async merge(): Promise<void> {
    this.merged++;
  }
  async destroy(): Promise<void> {}
}

describe("ClaudeAgent port (real driver, fake binary)", () => {
  it("returns telemetry from the driver and drives executeTask to a merge", async () => {
    const agent = new ClaudeAgent({
      model: "sonnet",
      bin: process.execPath,
      argvPrefix: [FAKE],
      permissionMode: "bypassPermissions",
    });
    const wt = new NoopWorktree();

    const res = await executeTask({
      task: { id: "t1", role: "backend", priorAttempts: 0 },
      prompt: "implement the thing",
      model: "sonnet",
      budgets,
      taskSpentUsd: 0,
      projectSpentUsd: 0,
      projectBudgetUsd: 25,
      ports: { agent, gate: passGate, worktree: wt },
    });

    expect(res.telemetry.outcome).toBe("ok");
    expect(res.telemetry.costUsd).toBeGreaterThan(0);
    expect(res.telemetry.usage.inputTokens).toBeGreaterThan(0);
    expect(res.decision.action).toBe("merge");
    expect(res.merged).toBe(true);
    expect(wt.merged).toBe(1);
  });
});
