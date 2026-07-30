/**
 * Runner selection: how the orchestrator executes tasks.
 *  - "sim"    → deterministic in-memory simulation (default; no subscription/git).
 *  - "claude" → the real `claude` CLI driver in real git worktrees + real gate.
 *
 * The engine is identical either way; only the ports differ (see claude-runner.ts).
 * A real run additionally requires a target git repo per project (workspace/<id>)
 * and a planner pass — see the roadmap in .claude/TASKS.md.
 */
export type RunnerMode = "sim" | "claude";

export function runnerMode(): RunnerMode {
  return process.env.RUNNER === "claude" ? "claude" : "sim";
}
