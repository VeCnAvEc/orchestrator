import { mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { git } from "../../driver/worktree";
import { CheckStage, GateStage } from "../../engine/gate";
import { cargoStages, cargoToolchain, findCargoRoot, singleChangedCrate } from "./cargo-gate";

/**
 * The target repo the orchestrator builds INTO (one git repo per project, under
 * `workspace/<projectId>`), plus the gate stages that repo supports.
 *
 * The repo is bootstrapped, not assumed: a fresh project gets `git init`, a README
 * carrying the spec, a repo-local git identity (so agent commits inside worktrees
 * work without touching the user's global git config), and one base commit — because
 * `git worktree add -b task/x <path> main` needs `main` to exist.
 */

const GIT_NAME = "vecnavec Orchestrator";
const GIT_EMAIL = "orchestrator@vecnavec.local";

/** Spec-driven artifacts live in the target repo, next to the code they govern. */
export const SPEC_DIR = "spec";
export const CONSTITUTION_PATH = `${SPEC_DIR}/constitution.md`;
export const CHANGES_DIR = `${SPEC_DIR}/changes`;

const MAX_CONSTITUTION_CHARS = 8_000;

/**
 * The constitution: standards and constraints that bind every task of the project
 * (the "governance layer"). It is a real file in the target repo — agents can read it,
 * humans can edit it, and every agent gets it in its prompt. A generated default is
 * written for a fresh repo; an adopted repo keeps whatever it already has.
 */
function defaultConstitution(name: string): string {
  return `# Constitution — ${name}

Binding standards for every task in this project. Agents receive this file with every
prompt; the gate enforces what can be checked mechanically. Edit it to steer the build.

## Non-negotiable
- Do the whole task, including tests. A draft someone else finishes is not done.
- Never weaken a test, type or lint rule to make the gate green.
- Touch only what the task needs. No drive-by refactors, no reformatting the repo.
- Commit your work on the task branch; the orchestrator merges commits, not worktrees.

## Conventions
- Match the style, layering and tooling already in the repo. Introduce a new dependency
  or a new pattern only when the task cannot be done without it, and say why in the commit.
- Every behavior change carries a test that would fail without it.
- Keep modules small and named for what they do; no \`utils.js\` dumping grounds.

## Quality gate
\`committed → typecheck → lint → test → build\` — whichever of these the repo defines.
Add a gate stage (an npm script) as soon as the stack supports one; from then on every
later task is held to it.
`;
}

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
    `# ${name}\n\nBuilt by the vecnavec Orchestrator from this spec.\n\n---\n\n${spec}\n`,
    "utf8",
  );
  await writeFile(join(repoDir, ".gitignore"), "node_modules/\ndist/\nbuild/\n.env\n*.log\n", "utf8");
  await mkdir(join(repoDir, SPEC_DIR), { recursive: true });
  await writeFile(join(repoDir, CONSTITUTION_PATH), defaultConstitution(name), "utf8");
  await gitOrThrow(["add", "-A"], repoDir);
  await gitOrThrow(["commit", "-m", "chore: bootstrap project repo from the spec"], repoDir);
  return repoDir;
}

/** The project's constitution, bounded for prompt injection (empty when absent). */
export async function readConstitution(repoDir: string): Promise<string> {
  try {
    const text = await readFile(join(repoDir, CONSTITUTION_PATH), "utf8");
    return text.trim().slice(0, MAX_CONSTITUTION_CHARS);
  } catch {
    return "";
  }
}

export class RepoAdoptionError extends Error {}

export interface AdoptedRepo {
  repoDir: string;
  /** The branch tasks branch off and merge back into. */
  base: string;
  /** True when the repo already has code (→ delta planning, not greenfield). */
  brownfield: boolean;
}

/**
 * Adopt an EXISTING repository as a project's target (brownfield). The orchestrator
 * never edits it directly — tasks still run in worktrees and only a green gate merges —
 * but it is someone's real code, so the preconditions are checked up front:
 * it must be a git repo, on a branch, with a clean tree and at least one commit.
 */
export async function adoptRepo(repoDir: string, orchestratorRoot?: string): Promise<AdoptedRepo> {
  const dir = resolve(repoDir);
  if (!existsSync(dir)) throw new RepoAdoptionError(`${dir} does not exist`);

  const top = await git(["rev-parse", "--show-toplevel"], dir);
  if (top.code !== 0) throw new RepoAdoptionError(`${dir} is not a git repository`);
  const root = top.stdout.trim();

  // Self-modification guard. It compares repository ROOTS, not paths: `workspace/<id>`
  // lives under the orchestrator's directory but is its own repo, and that is exactly
  // where target repos belong — only the orchestrator's own repo is off limits.
  if (orchestratorRoot && resolve(root) === resolve(orchestratorRoot)) {
    throw new RepoAdoptionError(
      "refusing to point agents at the orchestrator's own repository (self-modification)",
    );
  }

  const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
  if (head.code !== 0 || !head.stdout.trim()) {
    throw new RepoAdoptionError("repository is in a detached HEAD state — check out a branch first");
  }
  const base = head.stdout.trim();

  const hasCommit = await git(["rev-parse", "--verify", "HEAD"], root);
  if (hasCommit.code !== 0) throw new RepoAdoptionError("repository has no commits yet");

  const status = await git(["status", "--porcelain"], root);
  if (status.stdout.trim()) {
    throw new RepoAdoptionError(
      "working tree is not clean — commit or stash your changes before handing the repo to agents",
    );
  }

  // Agents commit inside worktrees; without an identity git refuses to commit.
  const email = await git(["config", "user.email"], root);
  if (!email.stdout.trim()) {
    await git(["config", "user.name", GIT_NAME], root);
    await git(["config", "user.email", GIT_EMAIL], root);
  }

  const files = await git(["ls-files"], root);
  const brownfield = files.stdout.trim().split(/\r?\n/).filter(Boolean).length > 0;
  return { repoDir: root, base, brownfield };
}

/**
 * A compact picture of an existing repo for the planner: the tracked tree (bounded)
 * plus the npm scripts, which are also exactly what the gate will run.
 */
export async function summarizeRepo(repoDir: string, maxFiles = 200): Promise<string> {
  const files = await git(["ls-files"], repoDir);
  const list = files.stdout.trim().split(/\r?\n/).filter(Boolean);
  const shown = list.slice(0, maxFiles);
  const lines = [
    `Tracked files (${list.length}${list.length > shown.length ? `, showing ${shown.length}` : ""}):`,
    ...shown.map((f) => `  ${f}`),
  ];
  try {
    const pkg = JSON.parse(await readFile(join(repoDir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    if (pkg.scripts) lines.push("", `npm scripts: ${Object.keys(pkg.scripts).join(", ")}`);
    if (pkg.dependencies) lines.push(`dependencies: ${Object.keys(pkg.dependencies).join(", ")}`);
  } catch {
    /* not a node project — the file list is enough */
  }
  const log = await git(["log", "-5", "--oneline"], repoDir);
  if (log.stdout.trim()) lines.push("", "Recent commits:", ...log.stdout.trim().split(/\r?\n/).map((l) => `  ${l}`));
  return lines.join("\n");
}

/** `spec/changes/<slug>/proposal.md` — the spec of record for one change. */
export function changePath(slug: string): string {
  return `${CHANGES_DIR}/${slug}/proposal.md`;
}

/**
 * Commit the change proposal to the base branch BEFORE any task runs: the spec lands
 * first, the code follows (and every task prompt can point at it).
 */
export async function commitChangeProposal(
  repoDir: string,
  slug: string,
  proposal: string,
): Promise<string> {
  const rel = changePath(slug);
  await mkdir(join(repoDir, CHANGES_DIR, slug), { recursive: true });
  await writeFile(join(repoDir, rel), `${proposal.trim()}\n`, "utf8");
  await gitOrThrow(["add", "--", rel], repoDir);
  const status = await git(["status", "--porcelain", "--", rel], repoDir);
  if (status.stdout.trim()) {
    await gitOrThrow(["commit", "-m", `spec: propose change ${slug}`, "--", rel], repoDir);
  }
  return rel;
}

/**
 * Archive a finished change (OpenSpec-style): the proposal moves under
 * `spec/changes/archive/` with the outcome appended, so the repo keeps the history of
 * what was proposed and what actually landed.
 */
export async function archiveChange(repoDir: string, slug: string, outcome: string): Promise<void> {
  const from = join(repoDir, CHANGES_DIR, slug);
  if (!existsSync(from)) return;
  const to = join(repoDir, CHANGES_DIR, "archive", slug);
  await mkdir(join(repoDir, CHANGES_DIR, "archive"), { recursive: true });
  await rename(from, to).catch(() => undefined);
  const proposal = join(to, "proposal.md");
  if (existsSync(proposal)) {
    const text = await readFile(proposal, "utf8");
    await writeFile(proposal, `${text.trimEnd()}\n\n---\n\n## Outcome\n\n${outcome}\n`, "utf8");
  }
  await git(["add", "-A", "--", CHANGES_DIR], repoDir);
  const status = await git(["status", "--porcelain", "--", CHANGES_DIR], repoDir);
  if (status.stdout.trim()) {
    await git(["commit", "-m", `spec: archive change ${slug}`, "--", CHANGES_DIR], repoDir);
  }
}

export interface BranchSummary {
  commits: Array<{ sha: string; subject: string }>;
  files: string[];
  branch: string;
}

/**
 * What a preserved branch actually contains: the commits an attempt managed to land and
 * the files they touch. This is the factual half of the handover report a human reads
 * when a task is stopped by a budget — "here is what was done, here is where it stopped".
 */
export async function branchSummary(repoDir: string, base: string, branch: string): Promise<BranchSummary> {
  const log = await git(["log", "--format=%h%x09%s", `${base}..${branch}`], repoDir);
  const commits = log.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split("\t");
      return { sha, subject: rest.join("\t") };
    });
  const diff = await git(["diff", "--name-only", `${base}...${branch}`], repoDir);
  const files = diff.stdout.trim().split(/\r?\n/).filter(Boolean);
  return { commits, files, branch };
}

/** URL/path-safe slug for a change directory. */
export function changeSlug(name: string, projectId: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "change"}-${projectId.slice(0, 8)}`;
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
 * Gate speed knobs (#12). The gate is the single biggest per-attempt cost in a real run —
 * every attempt re-ran the WHOLE suite and rebuilt from cold — so two levers narrow it
 * without weakening what "green" means:
 *
 *  - **scope**: the test stage runs only the tests related to the files this task's
 *    branch actually changed. It falls back to the full suite whenever scoping cannot be
 *    proven safe (unknown runner, a config/lockfile in the diff, a suspiciously wide diff).
 *  - **cacheDir**: a per-task directory that survives between attempts, so `tsc` keeps its
 *    `.tsbuildinfo` and `eslint` its cache instead of starting cold every time.
 */
export interface GateTuning {
  /** Files the task branch changed, relative to the repo root. */
  changedFiles?: string[];
  /** Absolute, per-task directory for incremental tool state (survives attempts). */
  cacheDir?: string;
  /** `diff` narrows what it safely can; `full` always runs everything. */
  scope?: "diff" | "full";
}

/** Beyond this many changed files, "related tests" stops being a narrowing at all. */
const MAX_SCOPED_FILES = 40;

/**
 * Files whose change can affect anything: build/test config, dependencies, CI. When one
 * of them moves, related-test selection is not trustworthy and the full suite runs.
 */
const GLOBAL_FILE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|(vite|vitest|jest|webpack|rollup|babel|tailwind|postcss)\.config\.[cm]?[jt]s|jest\.config\.json|eslint\.config\.[cm]?[jt]s|\.eslintrc([.-].*)?|\.env(\..*)?)$/i;

/** A test setup/helper file is loaded by every test, so it invalidates selection too. */
const TEST_SUPPORT = /(^|\/)(test|tests|__tests__|e2e)\/(setup|globalSetup|helpers?|fixtures?)/i;

/** The runner a repo's `test` script drives, when we can append/replace safely. */
function testRunner(script: string | undefined): "vitest" | "jest" | null {
  if (!script) return null;
  // A chained script does more than run tests; replacing it would skip the rest.
  if (/[&|;]/.test(script)) return null;
  if (/\bvitest\b/.test(script)) return "vitest";
  if (/\bjest\b/.test(script)) return "jest";
  return null;
}

/** True when a script is a single invocation of `bin`, safe to append flags to. */
function appendable(script: string | undefined, bin: RegExp): boolean {
  if (!script) return false;
  if (/[&|;><]/.test(script)) return false;
  return bin.test(script.trim());
}

/** Whether the changed set is narrow and ordinary enough to select tests from. */
export function scopable(changedFiles: string[] | undefined): boolean {
  if (!changedFiles?.length || changedFiles.length > MAX_SCOPED_FILES) return false;
  return !changedFiles.some((f) => GLOBAL_FILE.test(f) || TEST_SUPPORT.test(f));
}

/**
 * The gate for a target repo: the commit check, then whichever of
 * typecheck → lint → test → build the repo actually defines as npm scripts.
 * A stage the repo doesn't have yet can't be run — the earlier tasks in the DAG are
 * what add them (and once added, every later task is gated by them).
 */
export async function resolveGateStages(
  cwd: string,
  base: string,
  tuning: GateTuning = {},
): Promise<GateStage[]> {
  const stages: GateStage[] = [committedStage(base)];

  // Rust half. A repo can be all-cargo, all-npm or both; the stages are appended in the
  // same cheap-first order, so a polyglot repo still fails fast on the cheapest check.
  const cargoRoot = await findCargoRoot(cwd, (d) => readdir(d));
  if (cargoRoot !== null) {
    const toolchain = await cargoToolchain();
    const crate =
      tuning.scope !== "full" && scopable(tuning.changedFiles)
        ? await singleChangedCrate(cwd, cargoRoot, tuning.changedFiles!)
        : null;
    stages.push(
      ...cargoStages(cargoRoot, toolchain, {
        cacheDir: tuning.cacheDir ? join(tuning.cacheDir, "cargo-target") : undefined,
        crate,
      }),
    );
  }

  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    scripts = pkg.scripts ?? {};
  } catch {
    return stages; // no package.json — cargo (if any) and the commit check are the gate
  }

  const cache = tuning.cacheDir;
  const narrow = tuning.scope !== "full";

  for (const name of NPM_STAGES) {
    if (!scripts[name]) continue;
    const plain = ["run", "--silent", name];

    // test — run only what the diff can affect, when that is provably safe.
    if (name === "test" && narrow && scopable(tuning.changedFiles)) {
      const runner = testRunner(scripts.test);
      const files = tuning.changedFiles!;
      const scope = `tests related to ${files.length} changed file(s)`;
      // exit 1 = tests failed for real; anything else = the selector could not run, so
      // the full suite gets its say rather than the task eating a false red.
      if (runner === "vitest") {
        stages.push({
          name,
          command: "npx",
          args: ["vitest", "related", "--run", "--passWithNoTests", ...files],
          scope,
          fallbackArgs: plain,
          hardFailCodes: [1],
        });
        continue;
      }
      if (runner === "jest") {
        stages.push({
          name,
          command: "npx",
          args: ["jest", "--findRelatedTests", "--passWithNoTests", ...files],
          scope,
          fallbackArgs: plain,
          hardFailCodes: [1],
        });
        continue;
      }
    }

    // typecheck / lint — keep the repo's own script but let the tool remember its work.
    if (cache && name === "typecheck" && appendable(scripts.typecheck, /^(npx\s+)?tsc\b/)) {
      stages.push({
        name,
        command: "npm",
        args: [...plain, "--", "--incremental", "--tsBuildInfoFile", join(cache, "tsc.tsbuildinfo")],
        scope: "incremental",
        fallbackArgs: plain,
      });
      continue;
    }
    if (cache && name === "lint" && appendable(scripts.lint, /^(npx\s+)?eslint\b/)) {
      stages.push({
        name,
        command: "npm",
        args: [...plain, "--", "--cache", "--cache-location", join(cache, "eslint")],
        scope: "cached",
        fallbackArgs: plain,
      });
      continue;
    }

    stages.push({ name, command: "npm", args: plain });
  }
  return stages;
}

/**
 * The files a task branch changed, for scoping the gate. Deletions are excluded: a
 * removed path cannot be handed to a test selector. Empty on any git failure, which
 * simply means "don't narrow anything".
 */
export async function changedFilesOnBranch(worktreePath: string, base: string): Promise<string[]> {
  const r = await git(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`], worktreePath);
  if (r.code !== 0) return [];
  return r.stdout.trim().split(/\r?\n/).filter(Boolean);
}

/**
 * A per-task directory that outlives a single attempt, for incremental tool state.
 * It lives under `.git/` (never tracked, never shipped) and is keyed by task so two
 * agents running concurrently cannot corrupt each other's `.tsbuildinfo`.
 */
export async function ensureGateCacheDir(repoDir: string, taskId: string): Promise<string | undefined> {
  const dir = join(repoDir, ".git", "bos-gate-cache", taskId);
  try {
    await mkdir(dir, { recursive: true });
    return dir;
  } catch {
    return undefined; // caching is an optimization; never a reason to fail a gate
  }
}

/**
 * Dependency provisioning for worktrees.
 *
 * Git worktrees do not share node_modules, and the gate runs the repo's own npm scripts
 * (typecheck/lint/test/build). Without provisioning, a fresh worktree has no deps, so the
 * agent burns its whole turn budget on `npm install` (and npm-workspace confusion) before
 * it can build — the "migration hits max_turns" pathology we observed. We install ONCE in
 * the project's main repo and junction that node_modules into each worktree.
 *
 * `--no-package-lock` keeps the install from dirtying the main working tree (node_modules is
 * gitignored, package-lock is not). The install re-runs only when package.json / lockfile
 * change, tracked by a hashed marker under .git. Called under the repo's single-writer lock,
 * so installs never race.
 */
export async function provisionWorktreeDeps(repoDir: string, worktreePath: string): Promise<void> {
  if (!existsSync(join(repoDir, "package.json"))) return; // nothing to install yet
  await ensureRepoDeps(repoDir);
  await linkWorktreeDeps(repoDir, worktreePath);
}

/** Share the main repo's node_modules into a worktree via a junction (no copy, gitignored). */
export async function linkWorktreeDeps(repoDir: string, worktreePath: string): Promise<void> {
  const src = join(repoDir, "node_modules");
  const dst = join(worktreePath, "node_modules");
  if (existsSync(src) && !existsSync(dst)) {
    // "junction" needs no admin rights on Windows and behaves like a dir symlink elsewhere.
    await symlink(src, dst, "junction").catch(() => undefined);
  }
}

/**
 * Every package.json whose change should trigger a reinstall: the root, the lockfile, AND
 * each npm-workspace member's package.json. Hashing only the root missed deps added to a
 * sub-package (e.g. frontend/package.json), leaving the shared node_modules stale (bug 0a).
 */
async function depsManifestFiles(repoDir: string): Promise<string[]> {
  const files = ["package.json", "package-lock.json"];
  try {
    const root = JSON.parse(await readFile(join(repoDir, "package.json"), "utf8")) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const globs = Array.isArray(root.workspaces)
      ? root.workspaces
      : Array.isArray(root.workspaces?.packages)
        ? (root.workspaces?.packages ?? [])
        : [];
    for (const entry of globs) {
      if (entry.includes("*")) {
        // single-level glob like "packages/*": list the base dir's subdirectories
        const base = entry.replace(/[/\\]\*+$/, "");
        try {
          for (const d of await readdir(join(repoDir, base), { withFileTypes: true })) {
            if (d.isDirectory()) files.push(join(base, d.name, "package.json"));
          }
        } catch {
          /* base dir missing yet */
        }
      } else {
        files.push(join(entry, "package.json"));
      }
    }
  } catch {
    /* no/invalid root package.json — fall back to root + lockfile only */
  }
  return files;
}

export async function depsKey(repoDir: string): Promise<string> {
  const h = createHash("sha1");
  for (const f of await depsManifestFiles(repoDir)) {
    try {
      h.update(`${f}\0${await readFile(join(repoDir, f), "utf8")}\0`);
    } catch {
      /* file absent — folded into the hash as "missing" */
    }
  }
  return h.digest("hex");
}

/**
 * Is there an actual install here, as opposed to the empty shell one gets left with?
 *
 * `existsSync` was the whole check, and an emptied `node_modules` passes it. Combined with
 * an unchanged manifest hash that meant "up to date, skip" forever, so every task after the
 * first one arrived to a directory with no packages in it and had to work that out — and pay
 * for it — on its own turn budget (bug 14). One entry is enough to tell the two apart; the
 * marker still decides whether the install is *stale*.
 */
export function hasInstall(nodeModules: string): boolean {
  try {
    return readdirSync(nodeModules).some((e) => e !== ".vite" && !e.startsWith(".cache"));
  } catch {
    return false;
  }
}

/** Install deps in the main repo once, and again whenever package.json / lockfile change. */
async function ensureRepoDeps(repoDir: string): Promise<void> {
  const nodeModules = join(repoDir, "node_modules");
  const marker = join(repoDir, ".git", "bos-deps.sha1");
  const key = await depsKey(repoDir);
  let prev = "";
  try {
    prev = (await readFile(marker, "utf8")).trim();
  } catch {
    /* first install */
  }
  if (hasInstall(nodeModules) && prev === key) return; // up to date
  await npmInstall(repoDir);
  await writeFile(marker, key, "utf8").catch(() => undefined);
}

function npmInstall(cwd: string, timeoutMs = 8 * 60_000): Promise<void> {
  return new Promise((resolve) => {
    // npm on Windows is a .cmd shim, so it must go through a shell; the argv is tiny here
    // (unlike the agent driver) so there is no command-line-length concern.
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const child = spawn(npm, ["install", "--no-package-lock", "--no-audit", "--no-fund"], {
      cwd,
      windowsHide: true,
      shell: process.platform === "win32",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.on("error", done);
    child.on("close", done);
  });
}
