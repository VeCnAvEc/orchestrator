/**
 * Git worktree lifecycle — the isolation sandbox for a task (see
 * agents/skills/worktree-gate.md). One task = one worktree = one branch off base.
 * Isolation is enforced by git, not by the agent.
 *
 * All git calls go through argv arrays (never a shell string) — no interpolation
 * of task-controlled data into a command line.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function git(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", (e) => resolve({ code: null, stdout, stderr: e.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function gitOrThrow(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
  }
  return r.stdout.trim();
}

export interface Worktree {
  taskId: string;
  branch: string;
  path: string;
  base: string;
}

/**
 * Create an isolated worktree for a task, branched off `base` in `repoDir`.
 * The worktree lives in a temp dir so a destroyed task leaves the repo clean.
 */
export async function createWorktree(
  repoDir: string,
  taskId: string,
  base = "main",
): Promise<Worktree> {
  const branch = `task/${taskId}`;
  const parent = await mkdtemp(join(tmpdir(), "bos-wt-"));
  const path = join(parent, taskId);
  // Remove a stale branch of the same name (idempotent re-runs after a crash).
  await git(["branch", "-D", branch], repoDir);
  await gitOrThrow(["worktree", "add", "-b", branch, path, base], repoDir);
  return { taskId, branch, path, base };
}

/** Merge a passing worktree branch back into base (no-ff, so history shows the task). */
export async function mergeWorktree(repoDir: string, wt: Worktree): Promise<void> {
  await gitOrThrow(["checkout", wt.base], repoDir);
  await gitOrThrow(
    ["merge", "--no-ff", "-m", `task ${wt.taskId}`, wt.branch],
    repoDir,
  );
}

/** Tear down a worktree + its branch. Safe to call on a partially-created one. */
export async function destroyWorktree(
  repoDir: string,
  wt: Worktree,
): Promise<void> {
  await git(["worktree", "remove", "--force", wt.path], repoDir);
  await git(["branch", "-D", wt.branch], repoDir);
  await rm(wt.path, { recursive: true, force: true }).catch(() => undefined);
}

/** Are there uncommitted changes in the worktree? (Agents must commit their work.) */
export async function isDirty(worktreePath: string): Promise<boolean> {
  const out = await gitOrThrow(["status", "--porcelain"], worktreePath);
  return out.length > 0;
}

/**
 * Snapshot recovery: tear down whatever a crashed run left behind for a task, without
 * knowing the worktree path (that lived in the dead process's memory). Idempotent —
 * a task with nothing left over is a no-op.
 */
export async function pruneTaskWorktree(repoDir: string, taskId: string): Promise<void> {
  const paths = await listWorktrees(repoDir).catch(() => [] as string[]);
  for (const p of paths) {
    if (p.endsWith(`/${taskId}`) || p.endsWith(`\\${taskId}`)) {
      await git(["worktree", "remove", "--force", p], repoDir);
      await rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await git(["worktree", "prune"], repoDir);
  await git(["branch", "-D", `task/${taskId}`], repoDir);
}

/** List orphan worktrees for snapshot-recovery reconciliation on daemon boot. */
export async function listWorktrees(repoDir: string): Promise<string[]> {
  const out = await gitOrThrow(["worktree", "list", "--porcelain"], repoDir);
  return out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).trim());
}
