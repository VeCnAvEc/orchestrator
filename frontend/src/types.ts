// View models mirroring the backend API (backend/src/api/store/types.ts).

export type ProjectStatus = "intake" | "planning" | "running" | "done" | "failed" | "paused";
export type TaskStatus = "planned" | "queued" | "running" | "done" | "failed";
export type RunStatus = "running" | "success" | "failed" | "killed";
export type AgentRole = "planner" | "backend" | "frontend" | "qa" | "security" | "validator";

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
  tokensIn: number;
  tokensOut: number;
  costMicroUsd: number;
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
