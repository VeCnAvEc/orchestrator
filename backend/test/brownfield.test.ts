import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adoptRepo,
  archiveChange,
  changeSlug,
  commitChangeProposal,
  CONSTITUTION_PATH,
  ensureProjectRepo,
  readConstitution,
  RepoAdoptionError,
  summarizeRepo,
} from "../src/api/orchestrator/workspace";
import { planWithAgent } from "../src/api/orchestrator/claude-runner";
import { buildPlannerPrompt, parsePlan } from "../src/engine/planner";
import { git } from "../src/driver/worktree";

/**
 * Spec-driven development on an EXISTING codebase: adopt the repo, plan a delta
 * against it (the current code is the baseline), commit the change proposal as the
 * spec of record, and archive it with the outcome when the change lands.
 */

const FAKE = resolve(__dirname, "fixtures/fake-claude.mjs");

let workspace: string;
let repo: string;

/** A small "existing project" to adopt. */
async function existingRepo(dir: string, branch = "main"): Promise<string> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-b", branch], dir);
  await git(["config", "user.email", "dev@example.com"], dir);
  await git(["config", "user.name", "Dev"], dir);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "cli.js"), "export function cli(argv) { return argv; }\n", "utf8");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "existing", private: true, scripts: { test: "node --test" } }, null, 2),
    "utf8",
  );
  await git(["add", "-A"], dir);
  await git(["commit", "-m", "feat: existing code"], dir);
  return dir;
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "bos-bf-"));
  repo = join(workspace, "existing");
});
afterEach(async () => {
  delete process.env.FAKE_SCENARIO;
  await rm(workspace, { recursive: true, force: true });
});

describe("constitution", () => {
  it("is written into a bootstrapped repo and read back for prompts", async () => {
    const repoDir = await ensureProjectRepo(workspace, "p1", "Mini CRM", "spec");
    expect(existsSync(join(repoDir, CONSTITUTION_PATH))).toBe(true);
    const text = await readConstitution(repoDir);
    expect(text).toMatch(/Constitution — Mini CRM/);
    expect(text).toMatch(/Never weaken a test/);
  });

  it("is empty (not an error) for a repo that has none", async () => {
    await existingRepo(repo);
    expect(await readConstitution(repo)).toBe("");
  });
});

describe("adoptRepo", () => {
  it("adopts a clean repo and reports its base branch", async () => {
    await existingRepo(repo, "develop");
    const adopted = await adoptRepo(repo);
    // git rev-parse --show-toplevel returns forward slashes on Windows; resolve()
    // normalizes both paths to the native separator so the check is cross-platform.
    expect(resolve(adopted.repoDir)).toBe(resolve(repo));
    expect(adopted.base).toBe("develop");
    expect(adopted.brownfield).toBe(true);
  });

  it("refuses a dirty working tree", async () => {
    await existingRepo(repo);
    await writeFile(join(repo, "src", "cli.js"), "// half-finished edit\n", "utf8");
    await expect(adoptRepo(repo)).rejects.toBeInstanceOf(RepoAdoptionError);
  });

  it("refuses a path that is not a git repository", async () => {
    const plain = join(workspace, "plain");
    await mkdir(plain, { recursive: true });
    await expect(adoptRepo(plain)).rejects.toThrow(/not a git repository/);
  });

  it("refuses a detached HEAD", async () => {
    await existingRepo(repo);
    const head = await git(["rev-parse", "HEAD"], repo);
    await git(["checkout", head.stdout.trim()], repo);
    await expect(adoptRepo(repo)).rejects.toThrow(/detached HEAD/);
  });

  it("refuses to point agents at the orchestrator's own repository", async () => {
    await existingRepo(repo);
    await expect(adoptRepo(join(repo, "src"), repo)).rejects.toThrow(/self-modification/);
  });

  it("summarizes the repo for the planner: files, scripts, recent commits", async () => {
    await existingRepo(repo);
    const summary = await summarizeRepo(repo);
    expect(summary).toMatch(/src\/cli\.js/);
    expect(summary).toMatch(/npm scripts: test/);
    expect(summary).toMatch(/existing code/);
  });
});

describe("delta planning", () => {
  it("tells the planner the existing code is a baseline and demands a proposal", () => {
    const prompt = buildPlannerPrompt({
      spec: "add a --verbose flag",
      rolePrompt: "",
      skills: [],
      mode: "delta",
      constitution: "## Non-negotiable\n- no drive-by refactors",
      repoSummary: "Tracked files:\n  src/cli.js",
    });
    expect(prompt).toMatch(/DELTA MODE/);
    expect(prompt).toMatch(/immutable \*\*baseline\*\*/);
    expect(prompt).toMatch(/"proposal"/);
    expect(prompt).toMatch(/no drive-by refactors/);
    expect(prompt).toMatch(/src\/cli\.js/);
    expect(prompt).toMatch(/Change request/);
  });

  it("keeps the greenfield prompt free of delta rules", () => {
    const prompt = buildPlannerPrompt({ spec: "build a CRM", rolePrompt: "", skills: [] });
    expect(prompt).not.toMatch(/DELTA MODE/);
    expect(prompt).toMatch(/Spec \(TZ\)/);
  });

  it("parses the proposal out of a delta plan", () => {
    const plan = parsePlan(
      JSON.stringify({
        proposal: "# Change\n\nOnly the CLI changes.",
        tasks: [{ key: "a", title: "A", description: "d", acceptance: "x", role: "backend", deps: [] }],
      }),
    );
    expect(plan.proposal).toMatch(/Only the CLI changes/);
    expect(plan.tasks).toHaveLength(1);
  });

  it("plans a real delta through the planner agent (fake CLI) over an adopted repo", async () => {
    await existingRepo(repo);
    const adopted = await adoptRepo(repo);
    process.env.FAKE_SCENARIO = "plan_delta";

    const res = await planWithAgent({
      spec: "add a --verbose flag",
      repoDir: adopted.repoDir,
      mode: "delta",
      constitution: await readConstitution(adopted.repoDir),
      repoSummary: await summarizeRepo(adopted.repoDir),
      bin: process.execPath,
      argvPrefix: [FAKE],
    });

    expect(res.plan.tasks).toHaveLength(1);
    expect(res.plan.proposal).toMatch(/--verbose/);
    expect(res.plan.proposal).toMatch(/Untouched/);
  });
});

describe("change proposals in the target repo", () => {
  it("commits the proposal before any code and archives it with the outcome", async () => {
    await existingRepo(repo);
    const slug = changeSlug("Add verbose flag", "abcdef12-3456-7890-abcd-ef1234567890");
    expect(slug).toBe("add-verbose-flag-abcdef12");

    const rel = await commitChangeProposal(repo, slug, "# Add a --verbose flag\n\nOnly the CLI changes.");
    expect(rel).toBe(`spec/changes/${slug}/proposal.md`);
    expect(await readFile(join(repo, rel), "utf8")).toMatch(/--verbose/);

    // It is committed, not just written: the spec lands in history first.
    const log = await git(["log", "-1", "--oneline"], repo);
    expect(log.stdout).toMatch(new RegExp(`spec: propose change ${slug}`));
    const status = await git(["status", "--porcelain"], repo);
    expect(status.stdout.trim()).toBe("");

    await archiveChange(repo, slug, "2/2 tasks merged. No failures.");
    const archived = join(repo, "spec/changes/archive", slug, "proposal.md");
    expect(existsSync(archived)).toBe(true);
    expect(existsSync(join(repo, rel))).toBe(false);
    expect(await readFile(archived, "utf8")).toMatch(/## Outcome\n\n2\/2 tasks merged/);
    const archiveLog = await git(["log", "-1", "--oneline"], repo);
    expect(archiveLog.stdout).toMatch(/spec: archive change/);
  });

  it("archiving a change that was never proposed is a no-op", async () => {
    await existingRepo(repo);
    await expect(archiveChange(repo, "nothing-here", "n/a")).resolves.toBeUndefined();
  });
});
