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
}

export interface Plan {
  tasks: PlannedTask[];
}

/** Minimal task shape the DAG/supervisor reason over (decoupled from the ORM entity). */
export interface DagTask {
  id: string;
  deps: string[];
  status: TaskStatus;
}

/** Budgets applied to a task (from manifest role power / env defaults). */
export interface Budgets {
  maxAttempts: number;
  maxTurns: number;
  maxUsdPerTask: number;
  maxMinutesPerRun: number;
}
