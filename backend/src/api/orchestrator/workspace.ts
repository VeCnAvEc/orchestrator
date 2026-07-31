import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../driver/worktree";
import { CheckStage, GateStage } from "../../engine/gate";

/**
 * The target repo the orchestrator builds INTO (one git repo per project, under
 * `workspace/<projectId>`), plus the gate stages that repo supports.
 *
 * The repo is bootstrapped, not assumed: a fresh project gets `git init`, a README
 * carrying the spec, a repo-local git identity (so agent commits inside worktrees
 * work without touching the user's global git config), and one base commit — because
 * `git worktree add -b task/x <path> main` needs `main` to exist.
 */

const GIT_NAME = "BOS Orchestrator";
const GIT_EMAIL = "orchestrator@bos.local";

async function gitOrThrow(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Create (or reuse) the project's target repo and return its absolute path. */
export async function ensureProjectRepo(
  workspaceDir: string,
  projectId: string,
  name: string,
  spec: string,
): Promise<string> {
  const repoDir = join(workspaceDir, projectId);
  if (existsSync(join(repoDir, ".git"))) return repoDir;

  await mkdir(repoDir, { recursive: true });
  await gitOrThrow(["init", "-b", "main"], repoDir);
  await gitOrThrow(["config", "user.name", GIT_NAME], repoDir);
  await gitOrThrow(["config", "user.email", GIT_EMAIL], repoDir);

  await writeFile(
    join(repoDir, "README.md"),
    `# ${name}\n\nBuilt by the BOS orchestrator from this spec.\n\n---\n\n${spec}\n`,
    "utf8",
  );
  await writeFile(join(repoDir, ".gitignore"), "node_modules/\ndist/\nbuild/\n.env\n*.log\n", "utf8");
  await gitOrThrow(["add", "-A"], repoDir);
  await gitOrThrow(["commit", "-m", "chore: bootstrap project repo from the spec"], repoDir);
  return repoDir;
}

/**
 * "The agent actually committed its work" — the first gate stage of every real run.
 * Without it a run that edited nothing (or left everything dirty) would merge an empty
 * branch and be recorded as done.
 */
export function committedStage(base: string): CheckStage {
  return {
    name: "committed",
    async check(cwd: string) {
      const status = await git(["status", "--porcelain"], cwd);
      if (status.stdout.trim()) {
        return {
          passed: false,
          output:
            "Uncommitted changes are left in the worktree:\n" +
            `${status.stdout.trim().slice(0, 2000)}\n\n` +
            "Commit your work on the task branch (git add -A && git commit -m ...) — the orchestrator merges commits, not working trees.",
        };
      }
      const count = await git(["rev-list", "--count", `${base}..HEAD`], cwd);
      if ((count.stdout.trim() || "0") === "0") {
        return {
          passed: false,
          output: `No commits on this task branch (nothing to merge into ${base}). Implement the task and commit.`,
        };
      }
      return { passed: true, output: `${count.stdout.trim()} commit(s) ready to merge` };
    },
  };
}

const NPM_STAGES = ["typecheck", "lint", "test", "build"] as const;

/**
 * The gate for a target repo: the commit check, then whichever of
 * typecheck → lint → test → build the repo actually defines as npm scripts.
 * A stage the repo doesn't have yet can't be run — the earlier tasks in the DAG are
 * what add them (and once added, every later task is gated by them).
 */
export async function resolveGateStages(cwd: string, base: string): Promise<GateStage[]> {
  const stages: GateStage[] = [committedStage(base)];
  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    scripts = pkg.scripts ?? {};
  } catch {
    return stages; // no package.json yet — the commit check is the whole gate
  }
  for (const name of NPM_STAGES) {
    if (scripts[name]) stages.push({ name, command: "npm", args: ["run", "--silent", name] });
  }
  return stages;
}
