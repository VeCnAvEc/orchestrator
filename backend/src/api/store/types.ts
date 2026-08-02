import { AgentRole, ProjectStatus, RunStatus, TaskStatus } from "../../entities/enums";
import { HumanRequest } from "../../engine/human";
import { PlanMode } from "../../engine/types";

/** In-memory view models the API serves + streams. Mirror the ORM entities but are
 *  plain objects (the default demo runs without Postgres; the TypeORM adapter is the
 *  prod swap). Money is micro-USD; the frontend divides by 1e6. */

export interface ProjectView {
  id: string;
  name: string;
  spec: string;
  status: ProjectStatus;
  progress: number;
  taskCount: number;
  doneCount: number;
  failedCount: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  budgetMicroUsd: number;
  /** Absolute path of the target git repo the orchestrator builds into (real runs). */
  repoDir: string | null;
  /** Branch tasks branch off and merge into (`main` for a repo we bootstrapped). */
  baseBranch: string | null;
  /** `greenfield` — build it from scratch; `delta` — a change on an existing codebase. */
  planMode: PlanMode | null;
  /** Slug of the change proposal committed to the target repo (delta mode). */
  changeSlug: string | null;
  /** Whether agents of this project may `git push` (off by default). */
  allowPush: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Where a project skill's markdown lives: the shared library, or this project alone. */
export type SkillSource = "library" | "custom";

/**
 * A skill bound to one project. `library` skills carry only a name and are read fresh
 * from `agents/skills/<name>.md` on every run; `custom` skills carry their own markdown.
 * `roles` empty means the skill goes to every role, planner included.
 */
export interface ProjectSkillView {
  id: string;
  projectId: string;
  name: string;
  source: SkillSource;
  content: string | null;
  roles: AgentRole[];
  createdAt: string;
}

export interface TaskView {
  id: string;
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  role: AgentRole;
  status: TaskStatus;
  attempts: number;
  deps: string[];
  feedback: string | null;
  /** What a human must do before this task can run (status `needs_human`). */
  humanRequest: HumanRequest | null;
  /** Difficulty tier (1..6); drives the task's turn/money budget. */
  complexity: number;
  /** Scheduling order within the ready set (lower first). */
  priority: number;
  /** Model the current (or last) attempt of this task runs on; null until it first runs. */
  model: string | null;
  /** Commit count on the task branch at the end of the last attempt (progress marker). */
  progressCommits: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  /** Extra USD (micro) granted to this task by a human revive, on top of the role cap. */
  budgetBoostMicroUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface RunView {
  id: string;
  taskId: string;
  attempt: number;
  role: AgentRole;
  model: string | null;
  status: RunStatus;
  outcome: string | null;
  numTurns: number;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  gateResult: Record<string, unknown> | null;
  startedAt: string;
  endedAt: string | null;
}

export interface EventView {
  id: string;
  runId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  ts: string;
}

/** Event bus payloads (StoreService → gateway → clients). */
export type StoreEvent =
  | { kind: "project.updated"; project: ProjectView }
  | { kind: "task.updated"; task: TaskView }
  | { kind: "run.updated"; run: RunView }
  | { kind: "run.event"; runId: string; event: EventView };
