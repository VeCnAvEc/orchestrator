import { Injectable } from "@nestjs/common";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  AgentRole,
  ProjectStatus,
  RunStatus,
  TaskStatus,
} from "../../entities/enums";
import {
  EventView,
  ProjectView,
  RunView,
  StoreEvent,
  TaskView,
} from "./types";
import { IStore } from "./store.interface";

/**
 * In-memory store + event bus. It is the single source of truth for the default
 * (zero-setup) demo and the place every mutation emits a `StoreEvent` from — the
 * WebSocket gateway forwards those to the browser for the live board. A TypeORM-backed
 * implementation of the same surface is the production swap.
 */
@Injectable()
export class StoreService implements IStore {
  private readonly bus = new EventEmitter();
  private readonly projects = new Map<string, ProjectView>();
  private readonly tasks = new Map<string, TaskView>();
  private readonly runs = new Map<string, RunView>();
  private readonly events = new Map<string, EventView[]>(); // runId -> events

  constructor() {
    this.bus.setMaxListeners(1000);
  }

  on(fn: (e: StoreEvent) => void): () => void {
    this.bus.on("event", fn);
    return () => this.bus.off("event", fn);
  }
  private emit(e: StoreEvent) {
    this.bus.emit("event", e);
  }

  private now() {
    return new Date().toISOString();
  }

  // ── Projects ──────────────────────────────────────────────
  createProject(name: string, spec: string, budgetMicroUsd: number): ProjectView {
    const id = randomUUID();
    const p: ProjectView = {
      id,
      name,
      spec,
      status: ProjectStatus.Planning,
      progress: 0,
      taskCount: 0,
      doneCount: 0,
      failedCount: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      budgetMicroUsd,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.projects.set(id, p);
    this.emit({ kind: "project.updated", project: p });
    return p;
  }

  listProjects(): ProjectView[] {
    return [...this.projects.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  getProject(id: string): ProjectView | undefined {
    return this.projects.get(id);
  }

  patchProject(id: string, patch: Partial<ProjectView>): ProjectView {
    const p = this.projects.get(id);
    if (!p) throw new Error(`project ${id} not found`);
    Object.assign(p, patch, { updatedAt: this.now() });
    this.recomputeProject(p);
    this.emit({ kind: "project.updated", project: p });
    return p;
  }

  private recomputeProject(p: ProjectView) {
    const tasks = this.listTasks(p.id);
    p.taskCount = tasks.length;
    p.doneCount = tasks.filter((t) => t.status === TaskStatus.Done).length;
    p.failedCount = tasks.filter((t) => t.status === TaskStatus.Failed).length;
    p.progress = tasks.length ? p.doneCount / tasks.length : 0;
    p.tokensIn = tasks.reduce((s, t) => s + t.tokensIn, 0);
    p.tokensOut = tasks.reduce((s, t) => s + t.tokensOut, 0);
    p.costMicroUsd = tasks.reduce((s, t) => s + t.costMicroUsd, 0);
  }

  // ── Tasks ─────────────────────────────────────────────────
  createTask(t: Omit<TaskView, "id" | "createdAt" | "updatedAt">): TaskView {
    const id = randomUUID();
    const task: TaskView = { ...t, id, createdAt: this.now(), updatedAt: this.now() };
    this.tasks.set(id, task);
    this.emit({ kind: "task.updated", task });
    return task;
  }

  listTasks(projectId: string): TaskView[] {
    return [...this.tasks.values()]
      .filter((t) => t.projectId === projectId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  getTask(id: string): TaskView | undefined {
    return this.tasks.get(id);
  }

  patchTask(id: string, patch: Partial<TaskView>): TaskView {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`task ${id} not found`);
    Object.assign(t, patch, { updatedAt: this.now() });
    this.tasks.set(id, t);
    this.emit({ kind: "task.updated", task: t });
    this.recomputeProject(this.projects.get(t.projectId)!);
    this.emit({ kind: "project.updated", project: this.projects.get(t.projectId)! });
    return t;
  }

  // ── Runs + events ─────────────────────────────────────────
  startRun(r: Omit<RunView, "id" | "startedAt" | "endedAt" | "status">): RunView {
    const id = randomUUID();
    const run: RunView = { ...r, id, status: RunStatus.Running, startedAt: this.now(), endedAt: null };
    this.runs.set(id, run);
    this.events.set(id, []);
    this.emit({ kind: "run.updated", run });
    return run;
  }

  patchRun(id: string, patch: Partial<RunView>): RunView {
    const r = this.runs.get(id);
    if (!r) throw new Error(`run ${id} not found`);
    Object.assign(r, patch);
    this.runs.set(id, r);
    this.emit({ kind: "run.updated", run: r });
    return r;
  }

  listRuns(taskId: string): RunView[] {
    return [...this.runs.values()]
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
  getRun(id: string): RunView | undefined {
    return this.runs.get(id);
  }

  appendEvent(runId: string, type: string, payload: Record<string, unknown>): EventView {
    const list = this.events.get(runId) ?? [];
    const ev: EventView = { id: randomUUID(), runId, seq: list.length, type, payload, ts: this.now() };
    list.push(ev);
    this.events.set(runId, list);
    this.emit({ kind: "run.event", runId, event: ev });
    return ev;
  }
  listEvents(runId: string): EventView[] {
    return this.events.get(runId) ?? [];
  }

  // Convenience factory for task creation defaults.
  emptyTask(projectId: string, fields: Partial<TaskView>): Omit<TaskView, "id" | "createdAt" | "updatedAt"> {
    return {
      projectId,
      title: "",
      description: "",
      acceptance: "",
      role: AgentRole.Backend,
      status: TaskStatus.Planned,
      attempts: 0,
      deps: [],
      feedback: null,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      ...fields,
    };
  }
}
