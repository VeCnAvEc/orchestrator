import { RunResult } from "../driver/types";
import { Worktree } from "../driver/worktree";
import { GateResult } from "./gate";

/**
 * Ports (hexagonal boundaries) the engine depends on. Production wires these to the
 * claude driver, the gate runner, git worktrees, and TypeORM/BullMQ. Tests wire
 * fakes — so the orchestration logic is verified without spawning agents or a DB.
 */

export interface AgentRunInput {
  cwd: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface AgentPort {
  run(input: AgentRunInput): Promise<RunResult>;
}

export interface GatePort {
  run(cwd: string): Promise<GateResult>;
}

export interface WorktreePort {
  create(taskId: string): Promise<Worktree>;
  merge(wt: Worktree): Promise<void>;
  /** Throw the attempt away, branch included (the work was rejected on its merits). */
  destroy(wt: Worktree): Promise<void>;
  /**
   * Put the attempt away but keep its branch, so the next attempt resumes it. Used when
   * a run was cut off (turn cap, timeout, stop) rather than judged wrong. Optional:
   * an adapter without a notion of branches (the simulation) just destroys.
   */
  discard?(wt: Worktree): Promise<void>;
}
