import { AgentRole } from "../entities/enums";
import { findCycle } from "./dag";
import { Plan, PlannedTask } from "./types";

/**
 * Planner: turns a spec (TZ) into a validated DAG of tasks. It builds the planner
 * prompt and parses/validates the agent's structured JSON output. Kept separate
 * from the driver so parsing is unit-testable without spawning an agent.
 */

const VALID_ROLES = new Set<string>(Object.values(AgentRole));

/** Build the planner prompt: role fragment + skills + the spec + the output contract. */
export function buildPlannerPrompt(args: {
  spec: string;
  rolePrompt: string;
  skills: string[]; // resolved skill texts
}): string {
  const skills = args.skills.length
    ? `\n\n## Skills you must follow\n\n${args.skills.join("\n\n---\n\n")}`
    : "";
  return [
    args.rolePrompt,
    skills,
    "\n\n## Spec (TZ)\n\n",
    args.spec,
    "\n\n## Output contract\n\n",
    "Return ONLY a JSON object (optionally in a ```json fence), no prose:",
    "```json",
    '{ "tasks": [ { "key": "string, unique", "title": "string", "description": "string", "acceptance": "string", "role": "planner|backend|frontend|qa|security|validator", "deps": ["keys of prerequisite tasks"] } ] }',
    "```",
    "Rules: keys are unique and stable; deps reference existing keys only; no cycles; prefer many small atomic tasks; split backend/frontend into separate tasks with a dependency.",
  ].join("\n");
}

/** Extract the first JSON object from a possibly fenced / prose-wrapped string. */
export function extractJson(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  if (start === -1) return null;
  // Walk braces to find the matching close (handles nested objects).
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return candidate.slice(start, i + 1);
    }
  }
  return null;
}

export class PlanValidationError extends Error {}

/** Parse + validate the planner's output into a Plan, or throw PlanValidationError. */
export function parsePlan(text: string): Plan {
  const json = extractJson(text);
  if (!json) throw new PlanValidationError("no JSON object found in planner output");

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new PlanValidationError(`planner output is not valid JSON: ${(e as Error).message}`);
  }

  const tasksRaw = (raw as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasksRaw) || tasksRaw.length === 0) {
    throw new PlanValidationError("plan has no tasks");
  }

  const tasks: PlannedTask[] = [];
  const keys = new Set<string>();
  for (const [i, t] of tasksRaw.entries()) {
    const o = t as Record<string, unknown>;
    const key = String(o.key ?? "").trim();
    if (!key) throw new PlanValidationError(`task[${i}] missing key`);
    if (keys.has(key)) throw new PlanValidationError(`duplicate task key "${key}"`);
    keys.add(key);

    const role = String(o.role ?? "").trim();
    if (!VALID_ROLES.has(role)) {
      throw new PlanValidationError(`task "${key}" has invalid role "${role}"`);
    }
    const deps = Array.isArray(o.deps) ? o.deps.map((d) => String(d)) : [];
    tasks.push({
      key,
      title: String(o.title ?? key).trim(),
      description: String(o.description ?? "").trim(),
      acceptance: String(o.acceptance ?? "").trim(),
      role: role as AgentRole,
      deps,
    });
  }

  // Referential integrity: every dep must reference an existing key.
  for (const t of tasks) {
    for (const d of t.deps) {
      if (!keys.has(d)) {
        throw new PlanValidationError(`task "${t.key}" depends on unknown key "${d}"`);
      }
    }
  }

  // No cycles.
  const cyc = findCycle(tasks.map((t) => ({ id: t.key, deps: t.deps, status: "planned" as never })));
  if (cyc.length) throw new PlanValidationError(`plan has a dependency cycle: ${cyc.join(" -> ")}`);

  return { tasks };
}
