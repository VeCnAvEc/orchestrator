import { AgentRole, TaskStatus } from "../entities/enums";

/** A task as emitted by the planner (keys are plan-local, resolved to UUIDs on persist). */
export interface PlannedTask {
  key: string;
  title: string;
  description: string;
  acceptance: string;
  role: AgentRole;
  /** Keys of tasks this one depends on. */
  deps: string[];
  /** Difficulty tier (1..6) the planner assigned — drives the task's turn/money budget. */
  complexity: import("./complexity").Complexity;
  /** Scheduling order: lower runs first within the set of ready tasks. */
  priority: number;
  /**
   * Set when the task needs something only a human can obtain (an external credential,
   * developer access, an approval). Such a task is created parked in `needs_human` with
   * these instructions instead of being dispatched to an agent that cannot finish it.
   */
  humanRequest?: import("./human").HumanRequest;
}

export interface Plan {
  tasks: PlannedTask[];
  /**
   * Delta mode only: the change proposal in markdown — what changes, what stays
   * baseline, risks, rollback. It is committed to the target repo as the spec of
   * record for this change (see `spec/changes/<slug>/proposal.md`).
   */
  proposal?: string;
}

/**
 * How the planner treats the target repo.
 *  - greenfield: the repo is (essentially) empty; plan the whole thing.
 *  - delta:      the repo is an existing codebase — an immutable baseline. Plan only
 *                the change, the way a real change lands in a mature repo.
 */
export type PlanMode = "greenfield" | "delta";

/** Minimal task shape the DAG/supervisor reason over (decoupled from the ORM entity). */
export interface DagTask {
  id: string;
  deps: string[];
  status: TaskStatus;
  /** Scheduling order within the ready set (lower first); optional for callers that don't sort. */
  priority?: number;
}

/** Budgets applied to a task (from manifest role power / env defaults). */
export interface Budgets {
  maxAttempts: number;
  maxTurns: number;
  maxUsdPerTask: number;
  maxMinutesPerRun: number;
}
