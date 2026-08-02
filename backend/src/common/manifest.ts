import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AgentRole } from "../entities/enums";
import { Budgets } from "../engine/types";
import { repoRoot } from "./env";

/**
 * Loader for `agents/manifest.json` — the agent roster is data, not code. It supplies
 * three things the runtime needs per role:
 *   - the **model router** (`power.model`),
 *   - **budgets** (turns / USD caps that override the env defaults),
 *   - the **system prompt** (role fragment + the skills the role must follow) and the
 *     tool allow-set + command denylist that the driver enforces.
 *
 * Everything is read from disk once and cached; the files live in `agents/`.
 */

export interface RolePower {
  model?: string;
  /**
   * Model per complexity tier (#12): a trivial task does not need the model a very
   * complex one does, and the tier the planner already assigns is the signal. Keys are
   * tiers "1".."6"; a missing tier falls through to `model`. Opt-in per role, because
   * some roles (security, the planner) must not be quietly downgraded by an easy task.
   */
  modelByTier?: Record<string, string>;
  /**
   * Model to use instead when the primary one is not working out for this task —
   * an experimental model that gets rate-limited or errors out (see `fable` on the
   * security role). Applied on the NEXT attempt, so an experiment can never strand a task.
   */
  fallbackModel?: string;
  maxTurns?: number;
  maxUsdPerTask?: number;
}

export interface RoleRights {
  tools?: string[];
  writeScope?: string;
  canRunCommands?: boolean;
  commandAllow?: string[];
}

export interface RoleSpec {
  description: string;
  promptPath: string;
  skills: string[];
  rights: RoleRights;
  power: RolePower;
}

export interface Manifest {
  sharedSkills: string[];
  denylist: { patterns: string[] };
  budgetsDefault: Budgets;
  roles: Record<string, RoleSpec>;
}

const AGENTS_DIR = join(repoRoot, "agents");

let cached: Manifest | null = null;

export function loadManifest(dir = AGENTS_DIR): Manifest {
  if (cached && dir === AGENTS_DIR) return cached;
  const raw = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  if (dir === AGENTS_DIR) cached = raw;
  return raw;
}

/**
 * Agent markdown, cached against the file's mtime.
 *
 * The cache-forever version made the Skills page lie: it promises an edit applies to the
 * next agent run, but a long-lived daemon kept serving the text it read at boot. Keying
 * on mtime keeps the read cheap (one stat per run) and keeps the promise true.
 */
const fileCache = new Map<string, { mtimeMs: number; text: string }>();
function readAgentFile(relPath: string, dir = AGENTS_DIR): string {
  const path = join(dir, relPath);
  let mtimeMs = -1;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return ""; // a missing optional fragment must not break a run
  }
  const hit = fileCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.text;
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  fileCache.set(path, { mtimeMs, text });
  return text;
}

/** Strip the YAML frontmatter skills carry, keeping the instructional body. */
function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
}

/** A skill already reduced to its markdown — what `roleProfile` appends to the prompt. */
export interface ResolvedSkill {
  name: string;
  content: string;
}

/**
 * Read one skill from the shared library (`agents/skills/<name>.md`). Empty string when
 * the file is gone: a project referencing a deleted library skill must not break its
 * runs, it just stops carrying that instruction.
 */
export function librarySkillContent(name: string, dir = AGENTS_DIR): string {
  return stripFrontmatter(readAgentFile(join("skills", `${name}.md`), dir));
}

export interface RoleProfile {
  role: AgentRole;
  model: string;
  /** The model to try instead if this one keeps failing the task (empty when none). */
  fallbackModel: string | null;
  budgets: Budgets;
  tools: string[];
  commandAllow: string[];
  writeScope: string;
  /** Role prompt + all skills the role must follow, ready to prepend to a task prompt. */
  systemPrompt: string;
}

/**
 * Resolve everything the driver needs to run one role: model, budgets, rights and the
 * composed system prompt (role fragment + shared skills + role skills).
 *
 * `complexity` picks the model within the role (a trivial task on a cheap fast model, a
 * very complex one on the strong one) and `useFallback` swaps in the role's fallback
 * model — the caller decides that from the task's own history, so an experimental model
 * that keeps stalling stops being used for that task.
 */
/**
 * The model router itself: which model one role runs on at one complexity tier.
 *
 * Kept as its own function because two callers must agree — `roleProfile` (what actually
 * dispatches) and the `/api/models` read model (what the board promises a card will run
 * on). A second copy of this chain would silently drift from the first.
 */
export function resolveModel(
  role: AgentRole | string,
  opts: {
    /** The task's complexity tier (1..6), when known. */
    complexity?: number;
    /** `CLAUDE_DEFAULT_MODEL` — used only when the manifest names no model for the role. */
    defaultModel?: string;
    /** Take the role's fallback model instead of its primary one. */
    useFallback?: boolean;
    dir?: string;
  } = {},
): { model: string; fallbackModel: string | null } {
  const spec = loadManifest(opts.dir ?? AGENTS_DIR).roles[role];
  const primary =
    (opts.complexity !== undefined ? spec?.power?.modelByTier?.[String(opts.complexity)] : undefined) ??
    spec?.power?.model ??
    opts.defaultModel ??
    "sonnet";
  const fallback = spec?.power?.fallbackModel ?? null;
  return { model: opts.useFallback && fallback ? fallback : primary, fallbackModel: fallback };
}

export function roleProfile(
  role: AgentRole,
  overrides: {
    defaultModel?: string;
    budgets?: Budgets;
    dir?: string;
    /** The task's complexity tier (1..6), when known. */
    complexity?: number;
    /** Run this task on the role's fallback model instead of its primary one. */
    useFallback?: boolean;
    /**
     * Skills the PROJECT adds on top of the role's own (already resolved to markdown by
     * the caller — see `projectSkillsFor`). Additive by design: a project can teach its
     * agents its conventions, but it cannot drop `security` or `worktree-gate`.
     */
    projectSkills?: ResolvedSkill[];
  } = {},
): RoleProfile {
  const dir = overrides.dir ?? AGENTS_DIR;
  const manifest = loadManifest(dir);
  const spec = manifest.roles[role];
  const base: Budgets = overrides.budgets ?? manifest.budgetsDefault;

  const skillNames = [...new Set([...(manifest.sharedSkills ?? []), ...(spec?.skills ?? [])])];
  const skills = skillNames
    .map((s) => stripFrontmatter(readAgentFile(join("skills", `${s}.md`), dir)))
    .filter(Boolean);
  const rolePrompt = spec ? stripFrontmatter(readAgentFile(spec.promptPath, dir)) : "";

  // Project skills are a separate, clearly labelled block: an agent must be able to tell
  // "this is how this project works" from "this is how your role always works".
  //
  // Deduplicated against what the role already carries, by CONTENT rather than by name.
  // Picking a library skill the manifest already gives this role would otherwise send the
  // same markdown twice in one prompt — paid for on every run of every such task, and
  // `blockchain.md` alone is 8kb. Comparing text (not names) keeps a project's own skill
  // that happens to share a name with a library one, because that is different material.
  const alreadyCarried = new Set(skills);
  const projectSkills = (overrides.projectSkills ?? [])
    .map((s) => ({ name: s.name, body: stripFrontmatter(s.content).trim() }))
    .filter((s) => s.body && !alreadyCarried.has(s.body));

  const systemPrompt = [
    rolePrompt,
    skills.length ? `## Skills you must follow\n\n${skills.join("\n\n---\n\n")}` : "",
    projectSkills.length
      ? `## Project skills (this project only — binding)\n\n${projectSkills
          .map((s) => `### ${s.name}\n\n${s.body}`)
          .join("\n\n---\n\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");

  const { model, fallbackModel } = resolveModel(role, { ...overrides, dir });

  return {
    role,
    model,
    fallbackModel,
    budgets: {
      maxAttempts: base.maxAttempts,
      maxTurns: spec?.power?.maxTurns ?? base.maxTurns,
      maxUsdPerTask: spec?.power?.maxUsdPerTask ?? base.maxUsdPerTask,
      maxMinutesPerRun: base.maxMinutesPerRun,
    },
    tools: spec?.rights?.tools ?? [],
    commandAllow: spec?.rights?.commandAllow ?? [],
    writeScope: spec?.rights?.writeScope ?? "none",
    systemPrompt,
  };
}

/** The command denylist (regex sources) enforced for every role. */
export function denylistPatterns(dir = AGENTS_DIR): string[] {
  return loadManifest(dir).denylist?.patterns ?? [];
}

/**
 * The DEFAULT model each role runs on, straight from the manifest. A live run resolves
 * its model through `roleProfile` instead, which also applies the task's complexity tier
 * and any fallback — this is the roster view, not the routing decision.
 */
export function modelByRole(defaultModel = "sonnet"): Record<AgentRole, string> {
  const manifest = loadManifest();
  const out = {} as Record<AgentRole, string>;
  for (const role of Object.values(AgentRole)) {
    out[role] = manifest.roles[role]?.power?.model ?? defaultModel;
  }
  return out;
}
