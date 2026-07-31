import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KeyedMutex } from "../common/mutex";

/**
 * Single-writer lock on a target repo.
 *
 * Two agents finishing at the same moment both want to write to the SAME repo:
 * `git checkout main && git merge` from two processes races on `.git/index.lock`, and
 * the loser fails a task that was actually green. Worktree creation (branch delete +
 * `worktree add`) has the same problem. So every repo-mutating git operation runs
 * inside this lock.
 *
 * It is deliberately two-layered:
 *  - a keyed mutex, which serializes the workers inside one daemon without polling;
 *  - a `mkdir`-based lock directory, which is atomic on POSIX and Windows and so also
 *    holds across processes (a second daemon, a developer running the CLI by hand).
 * A lock older than `staleMs` is taken over — a crashed process must not wedge a repo
 * forever (this is the same "snapshot recovery" assumption: nothing in flight survives).
 */

const LOCK_DIR = "bos-repo.lock";
const inProcess = new KeyedMutex();

export interface RepoLockOptions {
  /** Give up waiting after this long (ms). */
  timeoutMs?: number;
  /** Treat a lock held longer than this as abandoned (ms). */
  staleMs?: number;
  /** Poll interval while waiting for another process (ms). */
  pollMs?: number;
}

export class RepoLockTimeout extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function acquireDir(lockPath: string, opts: Required<RepoLockOptions>): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    try {
      await mkdir(lockPath); // atomic: fails if it already exists
      await writeFile(join(lockPath, "owner"), `${process.pid} ${new Date().toISOString()}\n`, "utf8");
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;

      const age = await lockAge(lockPath);
      if (age !== null && age > opts.staleMs) {
        // Abandoned by a dead process — take it over.
        await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        const owner = await readFile(join(lockPath, "owner"), "utf8").catch(() => "unknown");
        throw new RepoLockTimeout(
          `timed out after ${opts.timeoutMs}ms waiting for the repo lock (held by: ${owner.trim()})`,
        );
      }
      await sleep(opts.pollMs);
    }
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function lockAge(lockPath: string): Promise<number | null> {
  try {
    const s = await stat(lockPath);
    return Date.now() - s.mtimeMs;
  } catch {
    return null; // vanished between our mkdir and the stat — just retry
  }
}

/**
 * Run `fn` as the only writer of `repoDir`. The lock lives inside `.git/` when there
 * is one, so it never shows up as an untracked file in the agent's worktree.
 */
export async function withRepoLock<T>(
  repoDir: string,
  fn: () => Promise<T>,
  options: RepoLockOptions = {},
): Promise<T> {
  const opts: Required<RepoLockOptions> = {
    timeoutMs: options.timeoutMs ?? 120_000,
    staleMs: options.staleMs ?? 10 * 60_000,
    pollMs: options.pollMs ?? 50,
  };
  const lockPath = join(repoDir, (await isDir(join(repoDir, ".git"))) ? ".git" : ".", LOCK_DIR);

  return inProcess.run(repoDir, async () => {
    await acquireDir(lockPath, opts);
    try {
      return await fn();
    } finally {
      await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
