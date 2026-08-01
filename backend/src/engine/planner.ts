import { AgentRole } from "../entities/enums";
import { asComplexity, TIERS } from "./complexity";
import { findCycle } from "./dag";
import { plannedHumanRequest } from "./human";
import { Plan, PlanMode, PlannedTask } from "./types";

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
  /** greenfield (default) plans the whole thing; delta plans a change to existing code. */
  mode?: PlanMode;
  /** The project's constitution (standards every task must respect), if it has one. */
  constitution?: string;
  /** A short description of the existing repo (tree/stack), for delta planning. */
  repoSummary?: string;
  /** The caps one task runs under — a task that cannot fit them must be split. */
  budgets?: { maxTurns: number; maxUsdPerTask: number };
}): string {
  const delta = args.mode === "delta";
  const skills = args.skills.length
    ? `\n\n## Skills you must follow\n\n${args.skills.join("\n\n---\n\n")}`
    : "";
  const constitution = args.constitution
    ? `\n\n## Project constitution (binding — every task must respect it)\n\n${args.constitution}`
    : "";
  const repo = args.repoSummary ? `\n\n## Existing repository\n\n${args.repoSummary}` : "";

  const taskShape =
    '{ "key": "string, unique", "title": "string", "description": "string", "acceptance": "string", ' +
    '"role": "backend|frontend|designer|qa|security", "deps": ["keys of prerequisite tasks"], ' +
    '"complexity": 1-6, "priority": integer, ' +
    '"human": null | { "what": "...", "url": "...", "credential": "NAME", "instructions": "..." } }';
  const contract = delta
    ? `{ "proposal": "markdown: what changes, what stays untouched, risks, how to roll back", "tasks": [ ${taskShape} ] }`
    : `{ "tasks": [ ${taskShape} ] }`;

  const tierLines = (Object.values(TIERS) as { tier: number; name: string; maxUsdPerTask: number; maxTurns: number }[])
    .map((t) => `    ${t.tier} = ${t.name} (~${t.maxTurns} turns, up to $${t.maxUsdPerTask})`)
    .join("\n");

  const rules = [
    "Rules: keys are unique and stable; deps reference existing keys only; no cycles;",
    "prefer many small atomic tasks; split backend/frontend into separate tasks with a dependency.",
    "",
    "COMPLEXITY (1-6) — rate each task by how much work it truly is. This sets its turn AND",
    "money budget, and the sum across tasks is shown to the human as the project's worst-case cost,",
    "so rate HONESTLY and STRICTLY — do not under-rate to look cheap, and do not pad. The tiers:",
    tierLines,
    "A task you cannot honestly fit in tier 4 should usually be SPLIT, not marked 5-6.",
    "",
    "PRIORITY — an integer ordering when tasks become ready (lower runs first). Foundations",
    "(schema, config, shared types) get the lowest numbers; leaf features and final QA the highest.",
    "Dependencies still gate readiness; priority only orders tasks that are ready at the same time.",
    "",
    "PARALLELISM — agents run concurrently, so a chain-shaped plan wastes them. Add a dependency",
    "ONLY when a task genuinely needs another's output. Keep independent branches parallel: e.g.",
    "the frontend scaffold need not wait for the whole backend, and unrelated endpoints/modules",
    "should NOT depend on each other. Aim for a wide DAG — several tasks ready at once — not a",
    "long line where each task waits for the previous one.",
    "",
    "ROLES — `backend` and `frontend` build features; `qa` writes tests; `security` audits.",
    "`designer` owns look & feel (design tokens, layout, hierarchy, component states, responsive",
    "and theming) and works OVER an existing UI. Any project with a real interface should get at",
    "least one designer task, depending on the frontend tasks it polishes — a UI that is only ever",
    "a side effect of feature work comes out looking like one. Do not give the designer feature work.",
    "",
    "HUMAN-REQUIRED TASKS — some steps no agent can perform: obtaining a bot token or API key,",
    "developer access on a vendor portal, an app review or permission grant, verifying a domain,",
    "adding a payment method, an OAuth consent screen, an app-store upload. Plan those as their own",
    "task with a `human` object (what to do, the URL, the credential name to paste back, numbered",
    "instructions) and make the tasks that need it depend on it. Do NOT hide such a step inside a",
    "coding task and do not invent a workaround: the task is parked for the operator, its dependents",
    "wait, and the run continues around it. Everything an agent CAN do stays an ordinary task.",
  ];
  if (args.budgets) {
    rules.push(
      "",
      `BUDGET PER TASK — hard limits, not guidance: about ${args.budgets.maxTurns} agent turns and ` +
        `$${args.budgets.maxUsdPerTask.toFixed(2)}. A task that cannot finish inside them is cut off ` +
        "mid-work and eventually fails, taking everything that depends on it with it.",
      "So: never plan 'scaffold the whole app' or 'set up the project' as one task. Split setup into",
      "steps that each land something checkable — dependencies+config, then one module, then its tests —",
      "and make the later ones depend on the earlier ones.",
    );
  }
  if (delta) {
    rules.push(
      "",
      "DELTA MODE — this is an existing codebase, not a blank page:",
      "- The current code is an immutable **baseline**. Plan only the change on top of it.",
      "- Do NOT plan to rewrite, re-scaffold or 'modernize' anything the spec did not ask for.",
      "- Reference real paths you saw in the repo; extend the conventions already there",
      "  (same test runner, same layering, same style) instead of introducing new ones.",
      "- Read before you plan: inspect the files the change touches.",
      "- `proposal` is the spec of record for this change and is committed to the repo:",
      "  state what changes, what explicitly stays untouched, the risks, and the rollback.",
      "- Keep the plan as small as the change actually is. Two good tasks beat six padded ones.",
    );
  }

  return [
    args.rolePrompt,
    skills,
    constitution,
    repo,
    `\n\n## ${delta ? "Change request" : "Spec (TZ)"}\n\n`,
    args.spec,
    "\n\n## Output contract\n\n",
    "Return ONLY a JSON object (optionally in a ```json fence), no prose:",
    "```json",
    contract,
    "```",
    ...rules,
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
    // complexity is coerced to a valid tier (defaults if missing/garbage); priority
    // defaults to the task's position so an omitted field still yields a stable order.
    const priorityRaw = Number(o.priority);
    // A `human` block parks the task for the operator instead of dispatching an agent
    // that cannot possibly finish it (#14); a malformed one is simply ignored.
    const humanRequest = plannedHumanRequest(o.human ?? o.humanRequest);
    tasks.push({
      key,
      title: String(o.title ?? key).trim(),
      description: String(o.description ?? "").trim(),
      acceptance: String(o.acceptance ?? "").trim(),
      role: role as AgentRole,
      deps,
      complexity: asComplexity(o.complexity),
      priority: Number.isFinite(priorityRaw) ? Math.trunc(priorityRaw) : i,
      ...(humanRequest ? { humanRequest } : {}),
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

  // Delta plans carry the change proposal that gets committed to the target repo.
  const proposalRaw = (raw as { proposal?: unknown }).proposal;
  const proposal = typeof proposalRaw === "string" && proposalRaw.trim() ? proposalRaw.trim() : undefined;

  return proposal ? { tasks, proposal } : { tasks };
}
