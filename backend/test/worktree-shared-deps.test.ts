import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktree, destroyWorktree, discardWorktree, git } from "../src/driver/worktree";
import { hasInstall, linkWorktreeDeps } from "../src/api/orchestrator/workspace";

/**
 * The shared `node_modules` must survive its worktrees.
 *
 * One install lives in the project's main repo and is junctioned into every worktree, so a
 * task does not spend its turn budget on `npm install`. `git worktree remove --force`
 * follows that junction on Windows and deletes what is on the far side of it — measured, not
 * assumed: the probe in .claude/bugs/14 leaves the shared directory empty. So the first task
 * to finish gutted the install for every task after it.
 */
describe("tearing down a worktree leaves the shared install alone", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A project repo with one commit and a populated `node_modules`, as provisioning leaves it. */
  async function project() {
    const root = mkdtempSync(join(tmpdir(), "bos-deps-"));
    roots.push(root);
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    await git(["init", "-b", "main"], repo);
    await git(["config", "user.name", "test"], repo);
    await git(["config", "user.email", "test@local"], repo);
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "base"], repo);

    const shared = join(repo, "node_modules");
    mkdirSync(join(shared, "typescript"), { recursive: true });
    writeFileSync(join(shared, "typescript", "package.json"), "{}");
    mkdirSync(join(shared, ".bin"), { recursive: true });
    writeFileSync(join(shared, ".bin", "tsc"), "#!/bin/sh\n");
    return { repo, shared };
  }

  const installed = (shared: string) => readdirSync(shared).sort();

  it("survives destroyWorktree — the teardown of a rejected attempt", async () => {
    const { repo, shared } = await project();
    const wt = await createWorktree(repo, "task-destroy", "main");
    await linkWorktreeDeps(repo, wt.path);
    expect(readdirSync(join(wt.path, "node_modules"))).toContain("typescript");

    await destroyWorktree(repo, wt);
    expect(installed(shared)).toEqual([".bin", "typescript"]);
  });

  it("survives discardWorktree — the teardown that keeps the branch", async () => {
    const { repo, shared } = await project();
    const wt = await createWorktree(repo, "task-discard", "main");
    await linkWorktreeDeps(repo, wt.path);

    await discardWorktree(repo, wt);
    expect(installed(shared)).toEqual([".bin", "typescript"]);
  });

  it("survives the stale-worktree cleanup that runs before a retry", async () => {
    const { repo, shared } = await project();
    const first = await createWorktree(repo, "task-retry", "main");
    await linkWorktreeDeps(repo, first.path);

    // Nothing holds it, so the next createWorktree for the same task clears it away.
    const second = await createWorktree(repo, "task-retry", "main");
    expect(installed(shared)).toEqual([".bin", "typescript"]);
    await destroyWorktree(repo, second);
  });

  it("leaves a worktree's OWN node_modules to the ordinary delete", async () => {
    const { repo } = await project();
    const wt = await createWorktree(repo, "task-own", "main");
    // Not a junction: an agent that installed for itself. Nothing outside is at stake.
    mkdirSync(join(wt.path, "node_modules", "left-pad"), { recursive: true });
    await expect(destroyWorktree(repo, wt)).resolves.toBeUndefined();
  });
});

/**
 * ...and the guard on the other side: an install that HAS been emptied must be rebuilt.
 * `existsSync` was the whole check, and an empty directory passes it.
 */
describe("an emptied shared install is not mistaken for an installed one", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("links nothing into a worktree when the shared directory is gone", async () => {
    const root = mkdtempSync(join(tmpdir(), "bos-deps-link-"));
    roots.push(root);
    const repo = join(root, "repo");
    const wt = join(root, "wt");
    mkdirSync(repo, { recursive: true });
    mkdirSync(wt, { recursive: true });

    await linkWorktreeDeps(repo, wt); // no node_modules in the repo at all
    expect(readdirSync(wt)).toEqual([]);
  });

  it("does not re-link over a node_modules the worktree already has", async () => {
    const root = mkdtempSync(join(tmpdir(), "bos-deps-relink-"));
    roots.push(root);
    const repo = join(root, "repo");
    const wt = join(root, "wt");
    mkdirSync(join(repo, "node_modules", "typescript"), { recursive: true });
    mkdirSync(join(wt, "node_modules", "left-pad"), { recursive: true });

    await linkWorktreeDeps(repo, wt);
    expect(readdirSync(join(wt, "node_modules"))).toEqual(["left-pad"]);
  });

  it("reads an empty (or cache-only) node_modules as no install at all", () => {
    const root = mkdtempSync(join(tmpdir(), "bos-deps-empty-"));
    roots.push(root);
    const nm = join(root, "node_modules");

    expect(hasInstall(nm)).toBe(false); // absent
    mkdirSync(nm);
    expect(hasInstall(nm)).toBe(false); // present and empty — what the teardown left behind
    mkdirSync(join(nm, ".vite")); // a test runner's cache, written through the junction
    expect(hasInstall(nm)).toBe(false);
    mkdirSync(join(nm, "typescript"));
    expect(hasInstall(nm)).toBe(true);
  });
});
