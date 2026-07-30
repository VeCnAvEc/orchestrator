import { EventView, ProjectView, RunView, StoreEvent, TaskView } from "./types";

/**
 * The store surface the API + orchestrator depend on. Two implementations:
 *  - StoreService     — in-memory (default demo).
 *  - TypeOrmStore     — Postgres-backed (production; same event emissions).
 * Depending on this interface (not the concrete class) is what makes the swap clean.
 */
export interface IStore {
  on(fn: (e: StoreEvent) => void): () => void;

  createProject(name: string, spec: string, budgetMicroUsd: number): ProjectView;
  listProjects(): ProjectView[];
  getProject(id: string): ProjectView | undefined;
  patchProject(id: string, patch: Partial<ProjectView>): ProjectView;

  createTask(t: Omit<TaskView, "id" | "createdAt" | "updatedAt">): TaskView;
  listTasks(projectId: string): TaskView[];
  getTask(id: string): TaskView | undefined;
  patchTask(id: string, patch: Partial<TaskView>): TaskView;
  emptyTask(
    projectId: string,
    fields: Partial<TaskView>,
  ): Omit<TaskView, "id" | "createdAt" | "updatedAt">;

  startRun(r: Omit<RunView, "id" | "startedAt" | "endedAt" | "status">): RunView;
  patchRun(id: string, patch: Partial<RunView>): RunView;
  listRuns(taskId: string): RunView[];
  getRun(id: string): RunView | undefined;

  appendEvent(runId: string, type: string, payload: Record<string, unknown>): EventView;
  listEvents(runId: string): EventView[];
}

/** DI token for injecting the active store implementation. */
export const STORE = Symbol("IStore");
