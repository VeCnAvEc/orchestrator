// View models mirroring the backend API (backend/src/api/store/types.ts).

export type ProjectStatus =
  | "intake"
  | "planning"
  | "running"
  | "done"
  | "failed"
  | "paused"
  | "needs_human";
export type TaskStatus = "planned" | "queued" | "running" | "done" | "failed" | "needs_human";
export type RunStatus = "running" | "success" | "failed" | "killed";
export type AgentRole =
  | "planner"
  | "backend"
  | "frontend"
  | "designer"
  | "qa"
  | "security"
  | "validator";

/** What a human must do before a parked task can continue (status `needs_human`). */
export interface HumanRequest {
  what: string;
  url?: string;
  credentialName?: string;
  instructions?: string;
  raisedBy: "planner" | "agent" | "human";
  raisedAt: string;
}

export interface Project {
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
  /** Target repo for real runs (null in the simulated demo). */
  repoDir?: string | null;
  /** `delta` = a change on an existing codebase; `greenfield` = built from scratch. */
  planMode?: "greenfield" | "delta" | null;
  /** Change proposal committed to the target repo (delta mode). */
  changeSlug?: string | null;
  /** Whether agents of this project may `git push` (off by default). */
  allowPush?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Bucket {
  runs: number;
  costMicroUsd: number;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
}

/** Aggregates for the metrics panel (GET /api/projects/:id/stats). */
export interface ProjectStats {
  projectId: string;
  status: ProjectStatus;
  tasks: {
    total: number;
    byStatus: Record<string, number>;
    retried: number;
    attempts: number;
    boosted: number;
    boostMicroUsd: number;
  };
  runs: { total: number; success: number; failed: number; byOutcome: Record<string, number>; cutOff: number };
  gate: { ran: number; passed: number; failed: number; passRate: number; failedStages: Record<string, number> };
  cost: {
    totalMicroUsd: number;
    budgetMicroUsd: number;
    budgetUsed: number;
    wastedMicroUsd: number;
    avgPerDoneTaskMicroUsd: number;
    byRole: Record<string, Bucket>;
    byModel: Record<string, Bucket>;
  };
  tokens: { in: number; out: number };
  time: { createdAt: string; updatedAt: string; elapsedMs: number; agentMs: number; longestRunMs: number };
}

export interface Task {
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
  /** Set when the task waits on a human (status `needs_human`). */
  humanRequest?: HumanRequest | null;
  /** Difficulty tier (1..6); drives the task's turn/money budget. */
  complexity: number;
  /** Scheduling order within the ready set (lower first). */
  priority: number;
  /** Model the current (or last) attempt runs on; null until the task first runs. */
  model?: string | null;
  /** Commit count on the task branch at the last attempt (progress marker). */
  progressCommits?: number;
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
  /** Extra allowance granted by an operator revive, on top of the role cap. */
  budgetBoostMicroUsd?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Run {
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
  gateResult: GateResult | null;
  startedAt: string;
  endedAt: string | null;
}

export interface GateStage {
  name: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  output: string;
  /** Set when the stage ran narrowed/incremental rather than over the whole repo (#12). */
  scope?: string;
}
export interface GateResult {
  passed: boolean;
  stages: GateStage[];
  feedback: string;
}

export interface RunEvent {
  id: string;
  runId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  ts: string;
}

export type StoreEvent =
  | { kind: "project.updated"; project: Project }
  | { kind: "task.updated"; task: Task }
  | { kind: "run.updated"; run: Run }
  | { kind: "run.event"; runId: string; event: RunEvent };

/**
 * The model router as data (GET /api/models): what each role runs on, per complexity
 * tier. Lets a card say which model it *will* get before it has ever run.
 */
export interface ModelRouting {
  defaultModel: string;
  roles: Record<string, { model: string; fallbackModel: string | null; byTier: Record<string, string> }>;
}

/** Where a project skill's markdown lives. */
export type SkillSource = "library" | "custom";

/**
 * A skill bound to one project, on top of what its role already carries. `library` skills
 * point at the shared library (edits there reach every project using them); `custom` ones
 * carry their own markdown and belong to this project. `roles: []` = every role.
 */
export interface ProjectSkill {
  id: string;
  projectId: string;
  name: string;
  source: SkillSource;
  content: string | null;
  roles: AgentRole[];
  createdAt: string;
}

/** A skill as submitted (no id yet) — what the picker builds and the API accepts. */
export interface ProjectSkillInput {
  name: string;
  source: SkillSource;
  content?: string;
  roles?: AgentRole[];
}

export type CredentialKind = "env" | "ssh";

/** What the API exposes about a stored credential — a mask, never the value. */
export interface Credential {
  id: string;
  projectId: string | null;
  name: string;
  kind: CredentialKind;
  description: string;
  roles: string[];
  hint: string;
  lastUsedAt: string | null;
  createdAt: string;
}
