import { join } from "node:path";
import { runAgent } from "../../driver/claude-driver";
import { StreamEvent } from "../../driver/types";
import {
  createWorktree,
  destroyWorktree,
  discardWorktree,
  mergeWorktree,
  Worktree,
} from "../../driver/worktree";
import { withRepoLock } from "../../driver/repo-lock";
import { GateResult, GateStage, runGate } from "../../engine/gate";
import { AgentPort, AgentRunInput, GatePort, WorktreePort } from "../../engine/ports";
import { RunResult } from "../../driver/types";
import { buildPlannerPrompt, parsePlan } from "../../engine/planner";
import { Plan, PlanMode } from "../../engine/types";
import { AgentRole } from "../../entities/enums";
import { roleProfile } from "../../common/manifest";
import { provisionWorktreeDeps, resolveGateStages } from "./workspace";

/**
 * Production adapters that back the engine's ports with the REAL `claude` CLI
 * driver, real git worktrees, and the real deterministic gate. Selected via
 * RUNNER=claude (see runner.ts). Behavior is identical to the sim path — the engine
 * (policy/budgets/retries/gate contract) doesn't know which adapter it's driving.
 *
 * Two controls are enforced here rather than in a prompt:
 *  - the role's **tool allow-set** (`--allowed-tools`, from agents/manifest.json),
 *  - the shared **command denylist**, as a PreToolUse hook (`deny-hook.mjs`) the CLI
 *    runs before every Bash call; it exits non-zero to block a denylisted command.
 */

const DENY_HOOK = join(__dirname, "..", "..", "driver", "deny-hook.mjs");

/** `--settings` payload installing the denylist hook for Bash tool calls. */
export function denyHookSettings(hookScript = DENY_HOOK): string {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `node ${JSON.stringify(hookScript)}` }],
        },
      ],
    },
  });
}

export interface ClaudeAgentOptions {
  model?: string;
  /** Live event sink for the transcript (each parsed stream-json line). */
  onEvent?: (event: StreamEvent) => void;
  /** Override the binary (tests point this at the fake claude). */
  bin?: string;
  argvPrefix?: string[];
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan";
  /** Role prompt + skills, appended to the CLI's system prompt. */
  systemPrompt?: string;
  /** Tool allow-set for this role (from the manifest rights). */
  tools?: string[];
  /** Install the command denylist hook (default: true). */
  denylist?: boolean;
  /** Extra environment for the agent process — granted credentials live here. */
  env?: NodeJS.ProcessEnv;
  /** Cancellation — an operator stopping the project kills the agent through this. */
  signal?: AbortSignal;
}

/** AgentPort backed by the claude CLI driver. */
export class ClaudeAgent implements AgentPort {
  constructor(private readonly opts: ClaudeAgentOptions = {}) {}

  run(input: AgentRunInput): Promise<RunResult> {
    const extraArgs: string[] = [];
    if (this.opts.systemPrompt) extraArgs.push("--append-system-prompt", this.opts.systemPrompt);
    if (this.opts.tools?.length) extraArgs.push("--allowed-tools", this.opts.tools.join(","));
    if (this.opts.denylist !== false) extraArgs.push("--settings", denyHookSettings());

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
      extraArgs,
      env: this.opts.env,
      signal: this.opts.signal,
      onEvent: this.opts.onEvent,
    });
  }
}

/**
 * GatePort backed by the real gate. Stages are resolved per run from the target repo
 * (commit check + whichever of typecheck/lint/test/build it defines), so the gate
 * grows with the codebase the agents are building instead of failing on scripts that
 * do not exist yet.
 */
export class RealGate implements GatePort {
  constructor(
    private readonly base = "main",
    private readonly stages?: GateStage[],
  ) {}
  async run(cwd: string): Promise<GateResult> {
    const stages = this.stages ?? (await resolveGateStages(cwd, this.base));
    return runGate({ cwd, stages });
  }
}

/**
 * WorktreePort backed by real git worktrees against a target repo.
 *
 * Every operation that mutates the shared repo (branch bookkeeping on create, the
 * checkout+merge, the teardown) runs under the repo's single-writer lock: with
 * AGENT_CONCURRENCY > 1 two agents finishing together would otherwise race on
 * `.git/index.lock` and fail a task that was actually green.
 */
export class RealWorktree implements WorktreePort {
  constructor(
    private readonly repoDir: string,
    private readonly base = "main",
  ) {}
  create(taskId: string): Promise<Worktree> {
    return withRepoLock(this.repoDir, async () => {
      const wt = await createWorktree(this.repoDir, taskId, this.base);
      // Share the project's node_modules into the worktree so the agent builds against
      // installed deps instead of burning its turn budget on `npm install`.
      await provisionWorktreeDeps(this.repoDir, wt.path);
      return wt;
    });
  }
  merge(wt: Worktree): Promise<void> {
    return withRepoLock(this.repoDir, () => mergeWorktree(this.repoDir, wt));
  }
  destroy(wt: Worktree): Promise<void> {
    return withRepoLock(this.repoDir, () => destroyWorktree(this.repoDir, wt));
  }
  /** Keep the branch: the attempt was cut off, not rejected. */
  discard(wt: Worktree): Promise<void> {
    return withRepoLock(this.repoDir, () => discardWorktree(this.repoDir, wt));
  }
}

export interface PlanRunResult {
  plan: Plan;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  model: string;
}

/**
 * Run the planner agent over a spec and return the validated DAG. The planner reads
 * the target repo (so it plans against what already exists) but writes nothing — its
 * tool rights in the manifest are read-only.
 */
export async function planWithAgent(args: {
  spec: string;
  repoDir: string;
  /** greenfield (default) or delta — a change on top of an existing codebase. */
  mode?: PlanMode;
  /** The project's constitution, if the target repo has one. */
  constitution?: string;
  /** What the existing repo looks like (delta planning). */
  repoSummary?: string;
  /** Caps one task runs under, so the planner sizes tasks to fit them. */
  budgets?: { maxTurns: number; maxUsdPerTask: number };
  maxMinutes?: number;
  bin?: string;
  argvPrefix?: string[];
  onEvent?: (e: StreamEvent) => void;
}): Promise<PlanRunResult> {
  const profile = roleProfile(AgentRole.Planner);
  const agent = new ClaudeAgent({
    model: profile.model,
    systemPrompt: profile.systemPrompt,
    tools: profile.tools,
    permissionMode: "default",
    bin: args.bin,
    argvPrefix: args.argvPrefix,
    onEvent: args.onEvent,
  });

  // The role prompt + skills already ride in the system prompt; the user prompt
  // carries the spec and the output contract the parser enforces.
  const prompt = buildPlannerPrompt({
    spec: args.spec,
    rolePrompt: "",
    skills: [],
    mode: args.mode,
    constitution: args.constitution,
    repoSummary: args.repoSummary,
    budgets: args.budgets,
  });
  const res = await agent.run({
    cwd: args.repoDir,
    prompt,
    model: profile.model,
    maxTurns: profile.budgets.maxTurns,
    timeoutMs: (args.maxMinutes ?? profile.budgets.maxMinutesPerRun) * 60_000,
  });

  const t = res.telemetry;
  if (t.outcome !== "ok" || !t.resultText) {
    throw new Error(
      `planner run did not complete (${t.outcome}${t.terminalReason ? `/${t.terminalReason}` : ""}): ` +
        `${(t.resultText ?? res.notes.join("; ")).slice(0, 500)}`,
    );
  }
  return {
    plan: parsePlan(t.resultText),
    costUsd: t.costUsd,
    tokensIn: t.usage.inputTokens,
    tokensOut: t.usage.outputTokens,
    model: profile.model,
  };
}
