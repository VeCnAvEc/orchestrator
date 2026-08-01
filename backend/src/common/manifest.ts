import { readFileSync } from "node:fs";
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

const fileCache = new Map<string, string>();
function readAgentFile(relPath: string, dir = AGENTS_DIR): string {
  const path = join(dir, relPath);
  const hit = fileCache.get(path);
  if (hit !== undefined) return hit;
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = ""; // a missing optional fragment must not break a run
  }
  fileCache.set(path, text);
  return text;
}

/** Strip the YAML frontmatter skills carry, keeping the instructional body. */
function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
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

  const systemPrompt = [
    rolePrompt,
    skills.length ? `## Skills you must follow\n\n${skills.join("\n\n---\n\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");

  const primary =
    (overrides.complexity !== undefined
      ? spec?.power?.modelByTier?.[String(overrides.complexity)]
      : undefined) ??
    spec?.power?.model ??
    overrides.defaultModel ??
    "sonnet";
  const fallback = spec?.power?.fallbackModel ?? null;

  return {
    role,
    model: overrides.useFallback && fallback ? fallback : primary,
    fallbackModel: fallback,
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
