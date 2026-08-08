/**
 * Git worktree lifecycle — the isolation sandbox for a task (see
 * agents/skills/worktree-gate.md). One task = one worktree = one branch off base.
 * Isolation is enforced by git, not by the agent.
 *
 * All git calls go through argv arrays (never a shell string) — no interpolation
 * of task-controlled data into a command line.
 */
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, unlink } from "node:fs/promises";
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
  /** True when this worktree continues a branch an earlier attempt left behind. */
  resumed?: boolean;
}

/**
 * Create an isolated worktree for a task, branched off `base` in `repoDir`.
 * The worktree lives in a temp dir so a destroyed task leaves the repo clean.
 */
/**
 * Liveness marker written inside a worktree while an attempt is using it.
 *
 * "Stale from a crash" and "live agent orphaned by a hard kill" are indistinguishable from
 * the filesystem, and the difference is expensive: a daemon killed with `taskkill /F` leaves
 * its agents running, the next instance re-enqueues their tasks, and the cleanup below
 * deletes the directory out from under an agent that is still writing into it. That
 * happened — the agent finished its implementation into a tree with no `.git` and could not
 * commit a line of it.
 *
 * A file refreshed while the run is in flight tells the two apart: recent means occupied.
 */
/** Older than this and nobody is home — an in-flight run refreshes far more often. */
const HEARTBEAT_STALE_MS = 3 * 60_000;

/**
 * The marker sits BESIDE the checkout, never inside it: agents commit with `git add -A`,
 * and a file in the worktree root would end up in the project's history.
 */
const heartbeatFile = (worktreePath: string): string => `${worktreePath}.run`;

/** Start (and keep) the heartbeat for a worktree; returns a stop function. */
export function holdWorktree(worktreePath: string, intervalMs = 30_000): () => void {
  const file = heartbeatFile(worktreePath);
  const beat = () => {
    // Synchronous, and deliberately so: the claim has to exist the moment this returns.
    // An awaited write leaves a window in which another attempt sees the path as free and
    // deletes it — which is the entire failure this mechanism exists to prevent.
    try {
      writeFileSync(file, `${process.pid} ${Date.now()}\n`, "utf8");
    } catch {
      /* a claim we cannot write is a claim we do not make */
    }
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    try {
      rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
  };
}

/** True when a worktree path shows signs of a run that is still going. */
export async function worktreeIsLive(worktreePath: string): Promise<boolean> {
  try {
    const raw = await readFile(heartbeatFile(worktreePath), "utf8");
    const at = Number(raw.trim().split(/\s+/)[1]);
    return Number.isFinite(at) && Date.now() - at < HEARTBEAT_STALE_MS;
  } catch {
    return false; // no marker, or unreadable → treat as free
  }
}

export async function createWorktree(
  repoDir: string,
  taskId: string,
  base = "main",
): Promise<Worktree> {
  const branch = `task/${taskId}`;

  // Self-heal stale worktrees for this task before adding a new one. A crash (e.g. power
  // loss) can leave an earlier worktree registered AND still on disk, holding `branch`
  // checked out — then `git worktree add <branch>` fails with
  // "fatal: '<branch>' is already checked out at <stale-path>" and every retry repeats it.
  // Remove the stale worktree (registration + dir) but KEEP the branch, so cut-off work
  // still resumes. Recovery does this at boot too, but doing it here makes creation
  // crash-safe on its own (Windows can leave the boot cleanup unable to remove a locked dir).
  for (const p of await listWorktrees(repoDir).catch(() => [] as string[])) {
    if (p.endsWith(`/${taskId}`) || p.endsWith(`\\${taskId}`)) {
      // Somebody is still working in there (see HEARTBEAT): leave it alone and take a
      // fresh path below. Deleting it would destroy a running agent's work.
      if (await worktreeIsLive(p)) continue;
      await unlinkSharedDeps(p);
      await git(["worktree", "remove", "--force", p], repoDir);
      await rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await git(["worktree", "prune"], repoDir);

  // A branch left behind by a run that was cut off mid-work (turn limit, timeout,
  // stop) is RESUMED — its commits are the previous attempt's progress. Attempts that
  // were rejected on their merits delete their branch, so there is nothing to resume.
  const existing = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoDir);
  const resumed = existing.code === 0;
  const add = (path: string): string[] =>
    resumed ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, base];

  // A STABLE path per task (rather than a fresh mkdtemp every attempt) is what lets the
  // incremental gate caches hit: `.tsbuildinfo` and the eslint cache key on absolute
  // file paths, so a worktree that moves each attempt starts cold every attempt. The
  // path is cleared first (the branch, not the checkout, holds the work) and any failure
  // — a locked directory on Windows, most likely — falls back to a temp dir, so the
  // optimization can never cost us the attempt.
  const stable = join(tmpdir(), "bos-wt", taskId);
  // Never wipe a path a live run is using — take the fallback path instead.
  const occupied = await worktreeIsLive(stable);
  if (!occupied) await rm(stable, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(join(tmpdir(), "bos-wt"), { recursive: true }).catch(() => undefined);
  if (!occupied) {
    const stableAdd = await git(add(stable), repoDir);
    if (stableAdd.code === 0) return { taskId, branch, path: stable, base, resumed };
  }

  const parent = await mkdtemp(join(tmpdir(), "bos-wt-"));
  const path = join(parent, taskId);
  await gitOrThrow(add(path), repoDir);
  return { taskId, branch, path, base, resumed };
}

/**
 * Force the repo's working tree to match its index, and report how many paths were missing.
 *
 * The tree can be left emptied while HEAD and the index are perfectly fine — after one real
 * run, 105 tracked files (the whole of `apps/`) were gone from disk. The reflog showed a
 * `reset` in the main repo that nothing in this codebase issues, so an agent did it from
 * inside a worktree; the exact command is still unidentified. Rather than guess, every
 * repo-mutating cycle converges the tree back to HEAD and says how much it had to put back,
 * so the next occurrence is visible instead of silent.
 *
 * It matters beyond cosmetics: `ensureRepoDeps` installs from the main repo's `package.json`,
 * and an operator opening the project sees an empty folder and assumes the work was lost.
 */
export async function restoreWorkingTree(repoDir: string): Promise<number> {
  const status = await git(["status", "--porcelain"], repoDir);
  if (status.code !== 0) return 0;
  const missing = status.stdout
    .split(/\r?\n/)
    .filter((l) => /^.?D /.test(l.trim()) || l.startsWith(" D") || l.startsWith("D "));
  if (!missing.length) return 0;
  await git(["checkout", "--", "."], repoDir);
  return missing.length;
}

/** Merge a passing worktree branch back into base (no-ff, so history shows the task). */
export async function mergeWorktree(repoDir: string, wt: Worktree): Promise<void> {
  await gitOrThrow(["checkout", wt.base], repoDir);
  const merge = await git(["merge", "--no-ff", "-m", `task ${wt.taskId}`, wt.branch], repoDir);
  if (merge.code !== 0) {
    // A conflicting (or otherwise failed) merge leaves the base working tree half-merged
    // with MERGE_HEAD set. Without aborting, EVERY later checkout/merge in this shared
    // repo fails with "you need to resolve your current index first" — one conflict
    // poisons the whole project. Abort to restore a clean base, then surface the conflict
    // so the task retries: the caller destroys the branch, and the next attempt branches
    // from the now-updated base (which holds the other task's files) and adapts to them.
    await git(["merge", "--abort"], repoDir);
    throw new Error(
      `git merge of ${wt.branch} into ${wt.base} conflicted (aborted): ${(merge.stderr || merge.stdout).trim()}`,
    );
  }
  // Force the base working tree to match HEAD on disk (bug 0b). `git checkout <base>` above is a
  // no-op when already on <base> and does NOT restore tracked files a previous op left deleted,
  // so between tasks the tree could show every file as deleted (`git status` D) even though HEAD
  // has them — the repo looked empty in an editor. Restoring from the index keeps it browsable.
  await git(["checkout", "--", "."], repoDir);
}

/**
 * Break the worktree's link to the shared node_modules BEFORE anything deletes the
 * worktree — otherwise the delete walks through it and empties the real install.
 *
 * `git worktree remove --force` follows a Windows junction and removes what is on the far
 * side of it: the project's one shared `node_modules`, gutted by the first task that
 * finishes (measured — see .claude/bugs/14). Node's own `fs.rm` unlinks the junction
 * instead of recursing, which is why this was invisible in the parts of the teardown
 * written in JS. Unlinking here makes the order explicit rather than relying on any
 * deleter's treatment of reparse points.
 *
 * A junction is a directory entry, so Windows wants `rmdir`; POSIX symlinks want `unlink`.
 * Both are tried, and neither touches the target.
 */
async function unlinkSharedDeps(worktreePath: string): Promise<void> {
  const link = join(worktreePath, "node_modules");
  try {
    if (!(await lstat(link)).isSymbolicLink()) return; // a real install, not our junction
  } catch {
    return; // no node_modules in this worktree
  }
  await unlink(link).catch(() => rmdir(link).catch(() => undefined));
}

/**
 * Put a worktree away but KEEP its branch: used when a run was cut off rather than
 * rejected (turn cap, timeout, an operator stopping the project). The next attempt
 * picks the branch back up instead of redoing the work — and paying for it again.
 */
export async function discardWorktree(repoDir: string, wt: Worktree): Promise<void> {
  await unlinkSharedDeps(wt.path);
  await git(["worktree", "remove", "--force", wt.path], repoDir);
  await git(["worktree", "prune"], repoDir);
  await rm(wt.path, { recursive: true, force: true }).catch(() => undefined);
}

/** Tear down a worktree + its branch. Safe to call on a partially-created one. */
export async function destroyWorktree(
  repoDir: string,
  wt: Worktree,
): Promise<void> {
  await unlinkSharedDeps(wt.path);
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
      await unlinkSharedDeps(p);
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
