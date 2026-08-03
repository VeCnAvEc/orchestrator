import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAgent, RealGate, RealWorktree, planWithAgent } from "../src/api/orchestrator/claude-runner";
import { RecordingWorktree } from "../src/api/orchestrator/orchestrator.service";
import {
  branchSummary,
  depsKey,
  ensureProjectRepo,
  linkWorktreeDeps,
  resolveGateStages,
} from "../src/api/orchestrator/workspace";
import { executeTask } from "../src/engine/supervisor";
import {
  createWorktree,
  destroyWorktree,
  git,
  listWorktrees,
  mergeWorktree,
  pruneTaskWorktree,
} from "../src/driver/worktree";
import { existsSync as fsExists } from "node:fs";
import { Budgets } from "../src/engine/types";

/**
 * The REAL execution path — real git worktrees, the real deterministic gate, the real
 * driver — with the `claude` binary swapped for the fake CLI fixture. Everything a
 * live run does (isolate → work → commit → gate → merge/destroy) is exercised here
 * without spending a subscription.
 */

const FAKE = resolve(__dirname, "fixtures/fake-claude.mjs");
const HOOK = resolve(__dirname, "../src/driver/deny-hook.mjs");
const budgets: Budgets = { maxAttempts: 6, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 };

let workspace: string;

const agentFor = (scenario: string) =>
  new ClaudeAgent({
    bin: process.execPath,
    argvPrefix: [FAKE],
    model: "sonnet",
    // The fake binary reads its scenario from the environment it inherits.
    ...(function setScenario() {
      process.env.FAKE_SCENARIO = scenario;
      return {};
    })(),
  });

async function run(repoDir: string, scenario: string, taskId: string, priorAttempts = 0) {
  return executeTask({
    task: { id: taskId, role: "backend", priorAttempts },
    prompt: "implement the thing",
    model: "sonnet",
    budgets,
    taskSpentUsd: 0,
    projectSpentUsd: 0,
    projectBudgetUsd: 25,
    ports: {
      agent: agentFor(scenario),
      gate: new RealGate("main"),
      worktree: new RealWorktree(repoDir, "main"),
    },
  });
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "bos-ws-"));
});
afterEach(async () => {
  delete process.env.FAKE_SCENARIO;
  await rm(workspace, { recursive: true, force: true });
});

describe("real path: worktree → agent → gate → merge", () => {
  it("bootstraps a target repo with the spec and a base commit", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p1", "Mini CRM", "build a CRM");
    expect(existsSync(join(repoDir, ".git"))).toBe(true);
    expect(await readFile(join(repoDir, "README.md"), "utf8")).toContain("build a CRM");
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir);
    expect(branch.stdout.trim()).toBe("main");
    // Reusing the same project id does not re-init or clobber the repo.
    await writeFile(join(repoDir, "keep.txt"), "x", "utf8");
    await ensureProjectRepo(workspace, "p1", "Mini CRM", "build a CRM");
    expect(existsSync(join(repoDir, "keep.txt"))).toBe(true);
  });

  it("merges a committed change into main and leaves no worktree behind", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p2", "Proj", "spec");
    const res = await run(repoDir, "code", "task-1");

    expect(res.telemetry.outcome).toBe("ok");
    expect(res.gate?.passed).toBe(true);
    expect(res.decision.action).toBe("merge");
    expect(res.merged).toBe(true);
    // The work is on main, and git is clean afterwards.
    expect(existsSync(join(repoDir, "feature.txt"))).toBe(true);
    expect(await listWorktrees(repoDir)).toHaveLength(1);
    const log = await git(["log", "--oneline"], repoDir);
    expect(log.stdout).toContain("fake agent implementation");
  });

  it("fails the gate when the agent leaves work uncommitted, and destroys the worktree", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p3", "Proj", "spec");
    const res = await run(repoDir, "no_commit", "task-2");

    expect(res.gate?.passed).toBe(false);
    expect(res.gate?.stages[0].name).toBe("committed");
    expect(res.decision.action).toBe("retry");
    expect(res.feedback).toMatch(/commit/i);
    // Nothing merged, no leftovers: main is untouched and the worktree is gone.
    expect(existsSync(join(repoDir, "feature.txt"))).toBe(false);
    expect(await listWorktrees(repoDir)).toHaveLength(1);
  });

  it("runs the repo's own npm stages and fails on a red one", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p4", "Proj", "spec");
    await writeFile(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "target", private: true, scripts: { test: "node -e \"process.exit(1)\"" } }),
      "utf8",
    );
    await git(["add", "-A"], repoDir);
    await git(["commit", "-m", "chore: add a failing test script"], repoDir);

    const stages = await resolveGateStages(repoDir, "main");
    expect(stages.map((s) => s.name)).toEqual(["committed", "test"]);

    const res = await run(repoDir, "code", "task-3");
    expect(res.gate?.passed).toBe(false);
    expect(res.gate?.stages.at(-1)?.name).toBe("test");
    expect(res.feedback).toMatch(/Gate failed at "test"/);
    expect(res.merged).toBe(false);
  });

  it("keeps the branch of a run that was cut off, and the next attempt resumes it", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p7", "Proj", "spec");

    // Attempt 1: the agent commits half the work and hits the turn limit.
    const first = await run(repoDir, "cut_off", "task-resume");
    expect(first.telemetry.outcome).toBe("incomplete");
    expect(first.merged).toBe(false);
    expect(first.decision.action).toBe("retry");
    expect(first.feedback).toMatch(/cut off/i);
    expect(first.feedback).toMatch(/continue from there/i);

    // The checkout is gone, but the branch (and its commit) survived.
    expect(await listWorktrees(repoDir)).toHaveLength(1);
    const branches = await git(["branch", "--list", "task/task-resume"], repoDir);
    expect(branches.stdout.trim()).not.toBe("");
    const log = await git(["log", "--oneline", "task/task-resume"], repoDir);
    expect(log.stdout).toContain("wip: first half");

    // Attempt 2 continues on that branch instead of starting over.
    const wt = new RealWorktree(repoDir, "main");
    const resumed = await wt.create("task-resume");
    expect(resumed.resumed).toBe(true);
    expect(existsSync(join(resumed.path, "step1.txt"))).toBe(true);
    await wt.destroy(resumed);
  });

  it("keeps the work when the money cap stops the task, not just the turn cap", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p9", "Proj", "spec");
    // The task has already spent its allowance AND the gate rejected this attempt, so the
    // cap is what ends it. (A green gate is banked regardless of the cap — see below.)
    const res = await executeTask({
      task: { id: "task-broke", role: "backend", priorAttempts: 1 },
      prompt: "implement the thing",
      model: "sonnet",
      budgets: { ...budgets, maxUsdPerTask: 0.01 },
      taskSpentUsd: 0.02,
      projectSpentUsd: 0.02,
      projectBudgetUsd: 25,
      ports: {
        agent: agentFor("code"),
        gate: new RealGate("main", [
          { name: "review", check: async () => ({ passed: false, output: "not good enough" }) },
        ]),
        worktree: new RealWorktree(repoDir, "main"),
      },
    });

    expect(res.decision.action).toBe("fail");
    expect(res.decision.budgetStop).toBe(true);
    expect(res.preserved).toBe(true);
    // The agent's commit is still there to hand over (or to resume from).
    const log = await git(["log", "--oneline", "task/task-broke"], repoDir);
    expect(log.stdout).toContain("fake agent implementation");
    const summary = await branchSummary(repoDir, "main", "task/task-broke");
    expect(summary.commits).toHaveLength(1);
    expect(summary.files).toContain("feature.txt");
    // Nothing merged: main is untouched.
    expect(existsSync(join(repoDir, "feature.txt"))).toBe(false);
  });

  /**
   * The money is already spent by the time the gate returns. Refusing to merge a verified
   * result saves nothing and guarantees paying for the same work again — on one real run
   * that discarded four green results worth $24.10 and stalled the project behind a task
   * that had in fact succeeded three times.
   */
  it("merges a gate-verified attempt even when it blew through the money cap", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p10", "Proj", "spec");
    const res = await executeTask({
      task: { id: "task-overspent", role: "backend", priorAttempts: 1 },
      prompt: "implement the thing",
      model: "sonnet",
      budgets: { ...budgets, maxUsdPerTask: 0.01 },
      taskSpentUsd: 5, // wildly over
      projectSpentUsd: 5,
      projectBudgetUsd: 25,
      ports: {
        agent: agentFor("code"),
        gate: new RealGate("main"),
        worktree: new RealWorktree(repoDir, "main"),
      },
    });

    expect(res.decision.action).toBe("merge");
    expect(res.merged).toBe(true);
    // The overspend is stated rather than hidden.
    expect(res.decision.reason).toMatch(/over the task cap/);
    // …and the work is actually on main, which is the whole point.
    expect(existsSync(join(repoDir, "feature.txt"))).toBe(true);
  });

  it("throws the branch away when the attempt was rejected on its merits", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p8", "Proj", "spec");
    const res = await run(repoDir, "no_commit", "task-rejected"); // red gate
    expect(res.gate?.passed).toBe(false);
    const branches = await git(["branch", "--list", "task/task-rejected"], repoDir);
    expect(branches.stdout.trim()).toBe("");
  });

  it("prunes an orphan worktree left by a crashed run (snapshot recovery)", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p5", "Proj", "spec");
    const wt = new RealWorktree(repoDir, "main");
    await wt.create("task-crashed"); // the process "dies" here — nothing tears it down
    expect(await listWorktrees(repoDir)).toHaveLength(2);

    await pruneTaskWorktree(repoDir, "task-crashed");
    expect(await listWorktrees(repoDir)).toHaveLength(1);
    const branches = await git(["branch", "--list", "task/task-crashed"], repoDir);
    expect(branches.stdout.trim()).toBe("");
  });

  it("plans a spec into a validated DAG through the planner agent", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p6", "Proj", "spec");
    process.env.FAKE_SCENARIO = "plan";
    const res = await planWithAgent({
      spec: "build an API and a UI",
      repoDir,
      bin: process.execPath,
      argvPrefix: [FAKE],
    });
    expect(res.plan.tasks.map((t) => t.key)).toEqual(["api", "ui"]);
    expect(res.plan.tasks[1].deps).toEqual(["api"]);
    expect(res.costUsd).toBeGreaterThan(0);
  });
});

/** The denylist is enforced by a PreToolUse hook, so it is tested as the CLI runs it. */
function runHook(payload: unknown): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [HOOK], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("close", (code) => resolvePromise({ code, stderr }));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

describe("denylist hook (PreToolUse)", () => {
  it("blocks a denylisted command with an explanation", async () => {
    const r = await runHook({ tool_name: "Bash", tool_input: { command: "git push origin main" } });
    expect(r.code).toBe(2); // exit 2 = block the tool call, feed stderr back to the agent
    expect(r.stderr).toMatch(/denylist/i);
  });

  it("blocks a destructive rm even when it is buried in a compound command", async () => {
    const r = await runHook({ tool_name: "Bash", tool_input: { command: "cd /tmp && rm -rf / --no-preserve-root" } });
    expect(r.code).toBe(2);
  });

  it("allows an ordinary build command", async () => {
    const r = await runHook({ tool_name: "Bash", tool_input: { command: "npm run test" } });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  });

  // Regression: the raw-device pattern used to be `>\s*/dev/(sd|nvme|null.*&)`, whose
  // greedy `null.*&` matched the everyday `> /dev/null 2>&1` idiom (the `&` in `2>&1`)
  // and blocked it — agents burned whole runs fighting the hook. Silencing output is safe.
  it("allows redirecting output to /dev/null (including 2>&1 and backgrounding)", async () => {
    for (const command of ["npm run build > /dev/null 2>&1", "server & echo up > /dev/null &", "tsc 2>&1 | tee log"]) {
      const r = await runHook({ tool_name: "Bash", tool_input: { command } });
      expect(r.code, command).toBe(0);
    }
  });

  it("still blocks writing to a raw block device", async () => {
    for (const command of ["echo x > /dev/sda", "cp a b > /dev/nvme0n1"]) {
      const r = await runHook({ tool_name: "Bash", tool_input: { command } });
      expect(r.code, command).toBe(2);
    }
  });

  it("ignores non-Bash payloads instead of blocking them", async () => {
    const r = await runHook({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } });
    expect(r.code).toBe(0);
  });
});

/**
 * Regression: a conflicting merge must NOT poison the shared repo. One task's branch
 * conflicting on a shared file used to leave `main` half-merged (MERGE_HEAD set), and
 * every later task then failed `git checkout main` with "resolve your current index
 * first" — one conflict took the whole project down. mergeWorktree now aborts the
 * conflicted merge so the base stays clean and the task can retry from the updated base.
 */
describe("mergeWorktree conflict handling", () => {
  async function initRepo(): Promise<string> {
    const repoDir = join(workspace, "repo");
    await git(["init", "-b", "main", repoDir], workspace);
    await git(["config", "user.email", "t@example.com"], repoDir);
    await git(["config", "user.name", "T"], repoDir);
    await writeFile(join(repoDir, "shared.txt"), "base\n", "utf8");
    await git(["add", "-A"], repoDir);
    await git(["commit", "-m", "base"], repoDir);
    return repoDir;
  }
  async function branchWith(repoDir: string, taskId: string, content: string) {
    const wt = await createWorktree(repoDir, taskId, "main");
    await writeFile(join(wt.path, "shared.txt"), content, "utf8");
    await git(["add", "-A"], wt.path);
    await git(["commit", "-m", `task ${taskId}`], wt.path);
    return wt;
  }

  it("aborts a conflicting merge, leaves the base clean, and lets later merges succeed", async () => {
    const repoDir = await initRepo();
    const a = await branchWith(repoDir, "conf-a", "from A\n");
    const b = await branchWith(repoDir, "conf-b", "from B\n"); // conflicts with A on shared.txt

    // First merge lands cleanly.
    await mergeWorktree(repoDir, a);
    expect((await git(["show", "main:shared.txt"], repoDir)).stdout).toContain("from A");

    // Second merge conflicts — it must throw AND not poison the repo.
    await expect(mergeWorktree(repoDir, b)).rejects.toThrow(/conflict/i);
    expect(fsExists(join(repoDir, ".git", "MERGE_HEAD"))).toBe(false);
    // The base is checkoutable and clean — the poison symptom is gone.
    expect((await git(["checkout", "main"], repoDir)).code).toBe(0);
    expect((await git(["status", "--porcelain"], repoDir)).stdout.trim()).toBe("");

    // The caller destroys the rejected branch; a fresh, non-conflicting task still merges.
    await destroyWorktree(repoDir, b);
    const c = await branchWith(repoDir, "conf-c", "from A\nplus C\n"); // branches off updated main
    await mergeWorktree(repoDir, c);
    expect((await git(["show", "main:shared.txt"], repoDir)).stdout).toContain("plus C");
  });

  // Bug 0b: a merge must leave the base working tree materialized on disk, even if a previous op
  // left tracked files deleted from the working dir — otherwise the repo looks empty in an editor.
  it("materializes the base working tree after a merge (restores files deleted on disk)", async () => {
    const repoDir = await initRepo(); // has committed shared.txt
    const wt = await createWorktree(repoDir, "clean-merge", "main");
    await writeFile(join(wt.path, "added.txt"), "new work\n", "utf8");
    await git(["add", "-A"], wt.path);
    await git(["commit", "-m", "add file"], wt.path);

    // Simulate the de-sync: delete a tracked file from the MAIN working tree (still in HEAD/index).
    await rm(join(repoDir, "shared.txt"));
    expect(existsSync(join(repoDir, "shared.txt"))).toBe(false);

    await mergeWorktree(repoDir, wt);

    // The merged file landed AND the deleted one was restored; the tree is clean again.
    expect(existsSync(join(repoDir, "added.txt"))).toBe(true);
    expect(existsSync(join(repoDir, "shared.txt"))).toBe(true);
    expect((await git(["status", "--porcelain"], repoDir)).stdout.trim()).toBe("");
  });
});

/**
 * Regression: a crash (e.g. power loss) leaves a task's worktree registered AND on disk,
 * still holding `task/<id>` checked out. createWorktree used to fail with
 * "'task/<id>' is already checked out at <stale-path>" on every retry, burning the task.
 * It now self-heals: it removes the stale worktree (keeping the branch) and resumes.
 */
describe("createWorktree crash-safety", () => {
  async function initRepo(): Promise<string> {
    const repoDir = join(workspace, "repo");
    await git(["init", "-b", "main", repoDir], workspace);
    await git(["config", "user.email", "t@example.com"], repoDir);
    await git(["config", "user.name", "T"], repoDir);
    await writeFile(join(repoDir, "f.txt"), "base\n", "utf8");
    await git(["add", "-A"], repoDir);
    await git(["commit", "-m", "base"], repoDir);
    return repoDir;
  }

  it("recreates a worktree for a task whose previous worktree was left behind by a crash", async () => {
    const repoDir = await initRepo();
    const id = "crash-task";

    // First attempt: a worktree with a commit (the cut-off progress on task/crash-task).
    const first = await createWorktree(repoDir, id);
    expect(first.resumed).toBe(false);
    await writeFile(join(first.path, "progress.txt"), "half done\n", "utf8");
    await git(["add", "-A"], first.path);
    await git(["commit", "-m", "wip"], first.path);

    // Simulate a crash: the worktree stays registered and on disk (NOT destroyed).
    expect((await git(["worktree", "add", first.path.replace(id, "dup"), `task/${id}`], repoDir)).code)
      .toBe(128); // sanity: the branch really is checked out and blocks a naive re-add

    // Next attempt self-heals and resumes the branch (its commit survives).
    const second = await createWorktree(repoDir, id);
    expect(second.resumed).toBe(true);
    expect(existsSync(join(second.path, "progress.txt"))).toBe(true);
    expect((await git(["log", "--oneline"], second.path)).stdout).toContain("wip");
  });
});

/**
 * Worktrees don't share node_modules, and the gate runs the repo's npm scripts — so deps
 * are junctioned from the project's main repo into each worktree instead of re-installed
 * per task (which used to make the agent burn its turn budget on `npm install`).
 */
describe("worktree dependency sharing", () => {
  it("junctions the repo node_modules into a worktree so deps are shared", async () => {
    const repoDir = join(workspace, "repo-dep");
    await mkdir(join(repoDir, "node_modules", "left-pad"), { recursive: true });
    await writeFile(join(repoDir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n", "utf8");
    const wtPath = join(workspace, "wt-dep");
    await mkdir(wtPath, { recursive: true });

    await linkWorktreeDeps(repoDir, wtPath);

    const shared = join(wtPath, "node_modules", "left-pad", "index.js");
    expect(existsSync(shared)).toBe(true);
    expect(await readFile(shared, "utf8")).toContain("module.exports");
  });

  it("is a no-op when the repo has no node_modules", async () => {
    const repoDir = join(workspace, "repo-nodep");
    const wtPath = join(workspace, "wt-nodep");
    await mkdir(repoDir, { recursive: true });
    await mkdir(wtPath, { recursive: true });
    await linkWorktreeDeps(repoDir, wtPath);
    expect(existsSync(join(wtPath, "node_modules"))).toBe(false);
  });

  // Bug 0a: the deps hash must react to a WORKSPACE sub-package's package.json, not just root,
  // or a dep added to frontend/ never triggers a reinstall and the shared node_modules goes stale.
  it("deps key changes when a workspace sub-package's package.json changes", async () => {
    const repoDir = join(workspace, "ws-repo");
    await mkdir(join(repoDir, "frontend"), { recursive: true });
    await writeFile(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "root", private: true, workspaces: ["backend", "frontend"] }),
      "utf8",
    );
    await mkdir(join(repoDir, "backend"), { recursive: true });
    await writeFile(join(repoDir, "backend", "package.json"), JSON.stringify({ name: "backend" }), "utf8");
    await writeFile(join(repoDir, "frontend", "package.json"), JSON.stringify({ name: "frontend", dependencies: {} }), "utf8");

    const before = await depsKey(repoDir);
    // add a dep to the FRONTEND sub-package only — root package.json is untouched
    await writeFile(
      join(repoDir, "frontend", "package.json"),
      JSON.stringify({ name: "frontend", dependencies: { react: "^19.0.0" } }),
      "utf8",
    );
    const after = await depsKey(repoDir);
    expect(after).not.toBe(before);
  });
});

/**
 * The decorator the orchestrator actually wraps the real worktree in must forward the whole
 * port. It once implemented only create/merge/destroy, and because the supervisor keeps a
 * branch with `if (preserve && ports.worktree.discard)`, the missing method silently meant
 * "destroy" — so every "the work is kept, not thrown away" handover pointed at a branch the
 * same call had just deleted, and the heartbeat that protects a live checkout was never
 * written. A port method that exists on the inner adapter and not on the wrapper is a
 * silent behaviour change, which is why this is pinned.
 */
describe("the worktree decorator forwards the whole port", () => {
  it("implements every method the real adapter does", () => {
    const real = new RealWorktree("/tmp/nowhere", "main");
    const wrapped = new RecordingWorktree(real, "/tmp/nowhere");
    for (const method of ["create", "merge", "destroy", "discard", "hold"] as const) {
      expect(typeof (real as unknown as Record<string, unknown>)[method], `RealWorktree.${method}`).toBe(
        "function",
      );
      expect(
        typeof (wrapped as unknown as Record<string, unknown>)[method],
        `RecordingWorktree.${method} — an unforwarded method silently changes behaviour`,
      ).toBe("function");
    }
  });

  it("keeps the branch when the inner adapter can, instead of falling through to destroy", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p11", "Proj", "spec");
    const wrapped = new RecordingWorktree(new RealWorktree(repoDir, "main"), repoDir);
    const wt = await wrapped.create("task-preserve");
    await writeFile(join(wt.path, "kept.txt"), "work\n");
    await git(["add", "-A"], wt.path);
    await git(["commit", "-m", "wip: worth keeping"], wt.path);

    await wrapped.discard(wt);

    // The checkout is gone, the branch and its commit are not.
    const branches = await git(["branch", "--list", "task/task-preserve"], repoDir);
    expect(branches.stdout.trim()).not.toBe("");
    const log = await git(["log", "--oneline", "task/task-preserve"], repoDir);
    expect(log.stdout).toContain("wip: worth keeping");
  });
});
