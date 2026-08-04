import { EMPTY_USAGE, Outcome, RunResult, RunTelemetry } from "../../driver/types";
import { Worktree } from "../../driver/worktree";
import { AgentPort, AgentRunInput, GatePort } from "../../engine/ports";
import { GateResult } from "../../engine/gate";
import { PlannedTask } from "../../engine/types";
import { AgentRole } from "../../entities/enums";

/**
 * Deterministic simulation of an agent + gate for the zero-setup demo. It burns no
 * subscription and touches no git, yet runs through the REAL engine (policy, gate
 * contract, budgets, retries). Swapping these for the claude driver + real gate +
 * git worktrees is a config change — the orchestration code above is identical.
 *
 * Behaviors are chosen per task key so the demo reliably shows: a clean build, a
 * provider error that retries, a gate failure that retries with feedback, and a
 * security finding that fails after the cap.
 */

/**
 * `turn-capped` models a run that burns every turn it was given and still does not finish.
 * The simulation had no way to represent that, which is why the escalation now watching for
 * it could not be tested — a real failure mode the demo was blind to.
 */
export type Behavior = "normal" | "provider-flaky" | "gate-flaky" | "hard-fail" | "turn-capped";

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Plausible, deterministic token/cost numbers for a run. */
export function simUsage(key: string, attempt: number) {
  const h = hash(`${key}:${attempt}`);
  // Use unsigned shift: `h >> 8` would go negative for h > 2^31 (signed 32-bit),
  // producing negative tokens/cost.
  const tokensIn = 800 + (h % 4200);
  const tokensOut = 300 + ((h >>> 8) % 2600);
  // fake per-token micro-USD rate (input cheap, output dear) — mirrors real pricing shape
  const costMicroUsd = tokensIn * 3 + tokensOut * 15;
  return { tokensIn, tokensOut, costMicroUsd };
}

function telemetry(outcome: Outcome, key: string, attempt: number, resultText: string): RunTelemetry {
  const u = simUsage(key, attempt);
  return {
    outcome,
    isError: outcome !== "ok",
    apiErrorStatus: outcome === "retryable" ? 429 : null,
    costUsd: u.costMicroUsd / 1_000_000,
    usage: { ...EMPTY_USAGE, inputTokens: u.tokensIn, outputTokens: u.tokensOut },
    modelUsage: [],
    // A run stopped at the ceiling used every turn it had; anything else used a handful.
    numTurns: outcome === "incomplete" ? 999 : 2 + (hash(key) % 12),
    durationMs: 1500 + (hash(`${key}${attempt}`) % 6000),
    rateLimited: outcome === "retryable",
    permissionDenials: [],
    resultText,
  };
}

export class SimAgent implements AgentPort {
  constructor(
    private readonly behavior: Behavior,
    private readonly key: string,
    private readonly attempt: number,
  ) {}

  async run(_input: AgentRunInput): Promise<RunResult> {
    // Cut off at the turn ceiling: the agent never reaches a verdict the gate can read.
    if (this.behavior === "turn-capped") {
      const t = telemetry("incomplete", this.key, this.attempt, "hit max turns");
      return {
        telemetry: { ...t, terminalReason: "max_turns" },
        exitCode: 0,
        notes: ["simulated max_turns"],
      };
    }
    // A provider-flaky task hits a 429 on its first attempt, then succeeds.
    if (this.behavior === "provider-flaky" && this.attempt === 1) {
      return {
        telemetry: telemetry("retryable", this.key, this.attempt, "provider returned 429"),
        exitCode: 0,
        notes: ["simulated 429"],
      };
    }
    return {
      telemetry: telemetry("ok", this.key, this.attempt, `implemented ${this.key}`),
      exitCode: 0,
      notes: [],
    };
  }
}

const passStage = (name: string) => ({ name, passed: true, exitCode: 0, durationMs: 200 + (hash(name) % 800), output: `${name} ok` });

export class SimGate implements GatePort {
  constructor(
    private readonly behavior: Behavior,
    private readonly key: string,
    private readonly attempt: number,
  ) {}

  async run(_cwd: string): Promise<GateResult> {
    // gate-flaky: first attempt fails on tests, later attempts pass.
    if (this.behavior === "gate-flaky" && this.attempt === 1) {
      return {
        passed: false,
        stages: [passStage("typecheck"), passStage("lint"), { name: "test", passed: false, exitCode: 1, durationMs: 900, output: "FAIL contacts empty-state: expected placeholder, got crash" }],
        feedback: 'Gate failed at "test" (exit 1):\nFAIL empty-state: component crashes when the list is empty — render a placeholder.',
      };
    }
    // hard-fail: a security finding blocks the merge on every attempt.
    if (this.behavior === "hard-fail") {
      return {
        passed: false,
        stages: [passStage("typecheck"), passStage("lint"), passStage("test"), { name: "build", passed: false, exitCode: 1, durationMs: 700, output: "security: IDOR on GET /deals/:id" }],
        feedback: "Security review blocked merge (#idor): GET /deals/:id returns any tenant's deal — the query filters only by id, missing the ownerId/tenant check. Add an ownership filter and a cross-tenant test.",
      };
    }
    return {
      passed: true,
      stages: [passStage("typecheck"), passStage("lint"), passStage("test"), passStage("build")],
      feedback: "",
    };
  }
}

/** No-op worktree for the in-memory demo (git isolation is exercised in the real path). */
export const simWorktree = {
  async create(taskId: string): Promise<Worktree> {
    return { taskId, branch: `task/${taskId}`, path: `sim://wt/${taskId}`, base: "main" };
  },
  async merge(): Promise<void> {},
  async destroy(): Promise<void> {},
};

interface DemoTask extends PlannedTask {
  behavior: Behavior;
}

/**
 * A canonical CRM/TaskManager plan for the demo — structured like a planner would
 * produce, with baked-in behaviors so the run reliably demonstrates every path.
 */
export function buildDemoPlan(): DemoTask[] {
  const R = AgentRole;
  return [
    { key: "schema", role: R.Backend, title: "DB schema: contacts & deals", description: "TypeORM entities + migration for contacts and deals.", acceptance: "migration runs; tables + FKs exist", deps: [], complexity: 3, priority: 1, behavior: "normal" },
    { key: "contacts-api", role: R.Backend, title: "Contacts CRUD API", description: "NestJS module: list/create/update/delete contacts with DTO validation.", acceptance: "endpoints pass integration tests", deps: ["schema"], complexity: 3, priority: 2, behavior: "provider-flaky" },
    { key: "deals-api", role: R.Backend, title: "Deals CRUD API", description: "NestJS module for deals, linked to contacts, with pagination.", acceptance: "endpoints pass integration tests", deps: ["schema"], complexity: 3, priority: 3, behavior: "normal" },
    { key: "contacts-ui", role: R.Frontend, title: "Contacts page", description: "React page: contacts list + create form, wired to the API.", acceptance: "renders + creates a contact", deps: ["contacts-api"], complexity: 3, priority: 4, behavior: "normal" },
    { key: "deals-ui", role: R.Frontend, title: "Deals board", description: "React board of deals grouped by stage, drag to move stage.", acceptance: "renders, empty-state, moves a deal", deps: ["deals-api"], complexity: 4, priority: 5, behavior: "gate-flaky" },
    { key: "qa", role: R.Qa, title: "E2E happy path", description: "Playwright e2e: create a contact, open a deal, move a stage.", acceptance: "e2e green", deps: ["contacts-ui", "deals-ui"], complexity: 2, priority: 6, behavior: "normal" },
    { key: "security", role: R.Security, title: "Security review", description: "Audit the diff for IDOR/authz before release.", acceptance: "no confirmed high/critical findings", deps: ["qa"], complexity: 2, priority: 7, behavior: "hard-fail" },
  ];
}
