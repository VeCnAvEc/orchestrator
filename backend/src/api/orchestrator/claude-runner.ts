import { runAgent } from "../../driver/claude-driver";
import { StreamEvent } from "../../driver/types";
import {
  createWorktree,
  destroyWorktree,
  mergeWorktree,
  Worktree,
} from "../../driver/worktree";
import { GateStage, npmStages, runGate } from "../../engine/gate";
import { AgentPort, AgentRunInput, GatePort, WorktreePort } from "../../engine/ports";
import { RunResult } from "../../driver/types";
import { GateResult } from "../../engine/gate";

/**
 * Production adapters that back the engine's ports with the REAL `claude` CLI
 * driver, real git worktrees, and the real deterministic gate. Selected via
 * RUNNER=claude (see runner.ts). Behavior is identical to the sim path — the engine
 * (policy/budgets/retries/gate contract) doesn't know which adapter it's driving.
 */

export interface ClaudeAgentOptions {
  model?: string;
  /** Live event sink for the transcript (each parsed stream-json line). */
  onEvent?: (event: StreamEvent) => void;
  /** Override the binary (tests point this at the fake claude). */
  bin?: string;
  argvPrefix?: string[];
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan";
}

/** AgentPort backed by the claude CLI driver. */
export class ClaudeAgent implements AgentPort {
  constructor(private readonly opts: ClaudeAgentOptions = {}) {}

  run(input: AgentRunInput): Promise<RunResult> {
    return runAgent({
      cwd: input.cwd,
      prompt: input.prompt,
      model: input.model ?? this.opts.model,
      maxTurns: input.maxTurns,
      timeoutMs: input.timeoutMs,
      bin: this.opts.bin,
      argvPrefix: this.opts.argvPrefix,
      // The worktree + denylist are the sandbox, so a coding run skips prompts.
      permissionMode: this.opts.permissionMode ?? "bypassPermissions",
      onEvent: this.opts.onEvent,
    });
  }
}

/** GatePort backed by the real gate (npm typecheck→lint→test→build by default). */
export class RealGate implements GatePort {
  constructor(private readonly stages: GateStage[] = npmStages()) {}
  run(cwd: string): Promise<GateResult> {
    return runGate({ cwd, stages: this.stages });
  }
}

/** WorktreePort backed by real git worktrees against a target repo. */
export class RealWorktree implements WorktreePort {
  constructor(
    private readonly repoDir: string,
    private readonly base = "main",
  ) {}
  create(taskId: string): Promise<Worktree> {
    return createWorktree(this.repoDir, taskId, this.base);
  }
  merge(wt: Worktree): Promise<void> {
    return mergeWorktree(this.repoDir, wt);
  }
  destroy(wt: Worktree): Promise<void> {
    return destroyWorktree(this.repoDir, wt);
  }
}
