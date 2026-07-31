import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyedMutex } from "../src/common/mutex";
import { RepoLockTimeout, withRepoLock } from "../src/driver/repo-lock";
import { RealWorktree } from "../src/api/orchestrator/claude-runner";
import { ensureProjectRepo } from "../src/api/orchestrator/workspace";
import { git, listWorktrees } from "../src/driver/worktree";

/**
 * Single-writer guarantees for the shared resource every parallel agent touches:
 * the target repo. Without them two agents merging at the same moment race on
 * `.git/index.lock` and one loses a task that had already passed the gate.
 */

describe("KeyedMutex", () => {
  it("serializes work under the same key and parallelizes across keys", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const work = (key: string, id: string, ms: number) =>
      m.run(key, async () => {
        log.push(`${id}:start`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${id}:end`);
      });

    await Promise.all([work("a", "a1", 30), work("a", "a2", 5), work("b", "b1", 5)]);

    // a1 must fully finish before a2 starts; b1 is free to interleave.
    expect(log.indexOf("a1:end")).toBeLessThan(log.indexOf("a2:start"));
    expect(log.filter((l) => l.startsWith("a"))).toEqual(["a1:start", "a1:end", "a2:start", "a2:end"]);
  });

  it("keeps the queue moving when a critical section throws", async () => {
    const m = new KeyedMutex();
    const boom = m.run("k", async () => {
      throw new Error("boom");
    });
    await expect(boom).rejects.toThrow("boom");
    await expect(m.run("k", async () => "next")).resolves.toBe("next");
    expect(m.busy("k")).toBe(false);
  });
});

describe("withRepoLock", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bos-lock-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lets only one holder into the critical section at a time", async () => {
    let inside = 0;
    let maxInside = 0;
    const enter = () =>
      withRepoLock(dir, async () => {
        inside++;
        maxInside = Math.max(maxInside, inside);
        await new Promise((r) => setTimeout(r, 15));
        inside--;
      });

    await Promise.all([enter(), enter(), enter(), enter()]);
    expect(maxInside).toBe(1);
  });

  it("releases the lock even when the body throws", async () => {
    await expect(
      withRepoLock(dir, async () => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    expect(existsSync(join(dir, "bos-repo.lock"))).toBe(false);
    await expect(withRepoLock(dir, async () => "ok")).resolves.toBe("ok");
  });

  it("times out instead of hanging when another process holds the lock", async () => {
    // Simulate a foreign process: create the lock directory behind our back.
    const lockPath = join(dir, "bos-repo.lock");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(lockPath);
    await writeFile(join(lockPath, "owner"), "999999 other-process\n", "utf8");

    await expect(withRepoLock(dir, async () => "never", { timeoutMs: 120, pollMs: 20 })).rejects.toBeInstanceOf(
      RepoLockTimeout,
    );
  });

  it("takes over a lock abandoned by a dead process", async () => {
    const lockPath = join(dir, "bos-repo.lock");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(lockPath);
    // staleMs = 0 → the existing lock counts as abandoned immediately.
    await expect(withRepoLock(dir, async () => "recovered", { staleMs: 0, timeoutMs: 500 })).resolves.toBe(
      "recovered",
    );
  });
});

describe("concurrent merges into the same repo", () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "bos-ws-"));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("lands every branch instead of losing one to an index.lock race", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p", "Proj", "spec");
    const wt = new RealWorktree(repoDir, "main");

    // Three agents work in parallel and finish at the same moment.
    const trees = await Promise.all(["t1", "t2", "t3"].map((id) => wt.create(id)));
    await Promise.all(
      trees.map(async (tree) => {
        await writeFile(join(tree.path, `${tree.taskId}.txt`), tree.taskId, "utf8");
        await git(["add", "-A"], tree.path);
        await git(["commit", "-m", `feat: ${tree.taskId}`], tree.path);
      }),
    );
    await Promise.all(trees.map((tree) => wt.merge(tree)));
    await Promise.all(trees.map((tree) => wt.destroy(tree)));

    // Every task's work is on main, and nothing is left behind.
    for (const id of ["t1", "t2", "t3"]) {
      expect(existsSync(join(repoDir, `${id}.txt`))).toBe(true);
    }
    expect(await listWorktrees(repoDir)).toHaveLength(1);
    const status = await git(["status", "--porcelain"], repoDir);
    expect(status.stdout.trim()).toBe("");
    expect(await readFile(join(repoDir, "t2.txt"), "utf8")).toBe("t2");
  });
});
