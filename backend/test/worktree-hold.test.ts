import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { holdWorktree, worktreeIsLive } from "../src/driver/worktree";

/**
 * The claim that keeps a second attempt from deleting a live agent's checkout.
 *
 * This is the mechanism behind a real incident: the daemon was hard-killed, which leaves
 * the agent process running; the next instance re-enqueued the task and its cleanup wiped
 * the directory the agent was still writing into. The agent finished its implementation
 * into a tree with no `.git` and could not commit a line of it.
 */
describe("a worktree claims itself while an attempt is running", () => {
  const dirs: string[] = [];
  const wt = () => {
    const parent = mkdtempSync(join(tmpdir(), "bos-hold-"));
    dirs.push(parent);
    const path = join(parent, "task-1");
    mkdirSync(path, { recursive: true });
    return path;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads as free before anything holds it", async () => {
    expect(await worktreeIsLive(wt())).toBe(false);
  });

  it("reads as live while held, and free again once released", async () => {
    const path = wt();
    const release = holdWorktree(path);
    expect(await worktreeIsLive(path)).toBe(true);
    release();
    expect(await worktreeIsLive(path)).toBe(false);
  });

  it("keeps the marker OUT of the checkout — agents commit with `git add -A`", async () => {
    const path = wt();
    const release = holdWorktree(path);
    // Beside the directory, never inside it.
    expect(existsSync(`${path}.run`)).toBe(true);
    expect(existsSync(join(path, ".bos-run"))).toBe(false);
    release();
  });

  it("treats an old marker as free — a crashed run must not block its own retry forever", async () => {
    const path = wt();
    const longAgo = Date.now() - 10 * 60_000;
    writeFileSync(`${path}.run`, `1234 ${longAgo}\n`, "utf8");
    expect(await worktreeIsLive(path)).toBe(false);
  });

  it("treats a corrupt marker as free rather than deadlocking on it", async () => {
    const path = wt();
    writeFileSync(`${path}.run`, "not a heartbeat", "utf8");
    expect(await worktreeIsLive(path)).toBe(false);
  });
});
