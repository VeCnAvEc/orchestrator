import { EventView, ProjectSkillView, ProjectView, RunView, StoreEvent, TaskView } from "./types";

/** A project skill as submitted — the store assigns the id and timestamp. */
export type NewProjectSkill = Omit<ProjectSkillView, "id" | "projectId" | "createdAt">;

/** A task as handed to the store before it has an id/timestamps. */
export type NewTask = Omit<TaskView, "id" | "createdAt" | "updatedAt">;

/** Project spend after an atomic increment, and whether the cap is now exhausted. */
export interface SpendState {
  spentMicroUsd: number;
  budgetMicroUsd: number;
  exhausted: boolean;
}

/**
 * The store surface the API + orchestrator depend on. Two implementations:
 *  - StoreService     — in-memory (default demo).
 *  - TypeOrmStore     — Postgres-backed (production; same event emissions).
 * Depending on this interface (not the concrete class) is what makes the swap clean.
 *
 * Everything is async so the Postgres implementation is a drop-in: the in-memory one
 * simply resolves immediately.
 */
export interface IStore {
  on(fn: (e: StoreEvent) => void): () => void;

  createProject(name: string, spec: string, budgetMicroUsd: number): Promise<ProjectView>;
  listProjects(): Promise<ProjectView[]>;
  getProject(id: string): Promise<ProjectView | undefined>;
  patchProject(id: string, patch: Partial<ProjectView>): Promise<ProjectView>;
  /** Delete a project and all its tasks/runs/events. */
  deleteProject(id: string): Promise<void>;

  /** Skills bound to this project, in insertion order. */
  listProjectSkills(projectId: string): Promise<ProjectSkillView[]>;
  /**
   * Replace a project's whole skill set. Replace rather than merge: the picker edits the
   * set as one thing, and a partial update would leave a removed skill silently in place.
   */
  setProjectSkills(projectId: string, skills: NewProjectSkill[]): Promise<ProjectSkillView[]>;

  createTask(t: NewTask): Promise<TaskView>;
  listTasks(projectId: string): Promise<TaskView[]>;
  getTask(id: string): Promise<TaskView | undefined>;
  patchTask(id: string, patch: Partial<TaskView>): Promise<TaskView>;
  /** Pure helper: task defaults. Sync — it touches no storage. */
  emptyTask(projectId: string, fields: Partial<TaskView>): NewTask;

  startRun(r: Omit<RunView, "id" | "startedAt" | "endedAt" | "status">): Promise<RunView>;
  patchRun(id: string, patch: Partial<RunView>): Promise<RunView>;
  listRuns(taskId: string): Promise<RunView[]>;
  getRun(id: string): Promise<RunView | undefined>;

  appendEvent(runId: string, type: string, payload: Record<string, unknown>): Promise<EventView>;
  listEvents(runId: string): Promise<EventView[]>;

  /**
   * Atomically add run cost to the project's spend and report the new state. The
   * Postgres implementation does this in a transaction with a row lock, so parallel
   * agents can never both slip past the project budget cap.
   *
   * `offTask` marks money that belongs to the project but to no task — planning, which
   * runs before the first task row exists. Postgres keeps one counter and does not care;
   * the in-memory store derives project spend from its tasks and needs to be told, or the
   * amount has nowhere to live and is silently lost.
   */
  addSpend(projectId: string, deltaMicroUsd: number, offTask?: boolean): Promise<SpendState>;
}

/** DI token for injecting the active store implementation. */
export const STORE = Symbol("IStore");
