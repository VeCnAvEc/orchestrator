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
  ProjectSkillView,
  ProjectView,
  RunView,
  StoreEvent,
  TaskView,
} from "./types";
import { IStore, NewProjectSkill, NewTask, SpendState } from "./store.interface";

/**
 * In-memory store + event bus. It is the single source of truth for the default
 * (zero-setup) demo and the place every mutation emits a `StoreEvent` from — the
 * WebSocket gateway forwards those to the browser for the live board. TypeOrmStore
 * implements the same async surface against Postgres for production.
 */
@Injectable()
export class StoreService implements IStore {
  private readonly bus = new EventEmitter();
  private readonly projects = new Map<string, ProjectView>();
  private readonly tasks = new Map<string, TaskView>();
  private readonly runs = new Map<string, RunView>();
  private readonly events = new Map<string, EventView[]>(); // runId -> events
  private readonly skills = new Map<string, ProjectSkillView[]>(); // projectId -> skills
  /**
   * Money a project spent outside any task — planning. Project spend is otherwise the sum
   * over tasks, and planning happens before the first task row exists, so without a place
   * of its own it was simply dropped on the floor.
   */
  private readonly offTaskSpend = new Map<string, number>(); // projectId -> microUSD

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
  async createProject(name: string, spec: string, budgetMicroUsd: number): Promise<ProjectView> {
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
      repoDir: null,
      baseBranch: null,
      planMode: null,
      changeSlug: null,
      allowPush: false,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.projects.set(id, p);
    this.emit({ kind: "project.updated", project: p });
    return p;
  }

  async listProjects(): Promise<ProjectView[]> {
    return [...this.projects.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async getProject(id: string): Promise<ProjectView | undefined> {
    return this.projects.get(id);
  }

  async patchProject(id: string, patch: Partial<ProjectView>): Promise<ProjectView> {
    const p = this.projects.get(id);
    if (!p) throw new Error(`project ${id} not found`);
    Object.assign(p, patch, { updatedAt: this.now() });
    this.recomputeProject(p);
    this.emit({ kind: "project.updated", project: p });
    return p;
  }

  async deleteProject(id: string): Promise<void> {
    for (const task of [...this.tasks.values()].filter((t) => t.projectId === id)) {
      for (const run of [...this.runs.values()].filter((r) => r.taskId === task.id)) {
        this.events.delete(run.id);
        this.runs.delete(run.id);
      }
      this.tasks.delete(task.id);
    }
    this.skills.delete(id);
    this.projects.delete(id);
  }

  // ── Project skills ────────────────────────────────────────
  async listProjectSkills(projectId: string): Promise<ProjectSkillView[]> {
    return this.skills.get(projectId) ?? [];
  }

  async setProjectSkills(projectId: string, skills: NewProjectSkill[]): Promise<ProjectSkillView[]> {
    if (!this.projects.has(projectId)) throw new Error(`project ${projectId} not found`);
    const rows = skills.map((s) => ({ ...s, id: randomUUID(), projectId, createdAt: this.now() }));
    this.skills.set(projectId, rows);
    return rows;
  }

  private recomputeProject(p: ProjectView) {
    const tasks = this.tasksOf(p.id);
    p.taskCount = tasks.length;
    p.doneCount = tasks.filter((t) => t.status === TaskStatus.Done).length;
    p.failedCount = tasks.filter((t) => t.status === TaskStatus.Failed).length;
    p.progress = tasks.length ? p.doneCount / tasks.length : 0;
    p.tokensIn = tasks.reduce((s, t) => s + t.tokensIn, 0);
    p.tokensOut = tasks.reduce((s, t) => s + t.tokensOut, 0);
    p.costMicroUsd =
      tasks.reduce((s, t) => s + t.costMicroUsd, 0) + (this.offTaskSpend.get(p.id) ?? 0);
  }

  /**
   * Project spend is tracked on the tasks, so an increment is just a recompute here —
   * single-threaded JS gives the atomicity Postgres needs a transaction for. The one
   * exception is money no task can carry (planning, which runs before the first task
   * exists): that is banked separately and added by `recomputeProject`.
   */
  async addSpend(projectId: string, deltaMicroUsd: number, offTask = false): Promise<SpendState> {
    const p = this.projects.get(projectId);
    if (!p) throw new Error(`project ${projectId} not found`);
    if (offTask && deltaMicroUsd) {
      this.offTaskSpend.set(projectId, (this.offTaskSpend.get(projectId) ?? 0) + deltaMicroUsd);
    }
    this.recomputeProject(p);
    return {
      spentMicroUsd: p.costMicroUsd,
      budgetMicroUsd: p.budgetMicroUsd,
      exhausted: p.budgetMicroUsd > 0 && p.costMicroUsd >= p.budgetMicroUsd,
    };
  }

  // ── Tasks ─────────────────────────────────────────────────
  async createTask(t: NewTask): Promise<TaskView> {
    const id = randomUUID();
    const task: TaskView = { ...t, id, createdAt: this.now(), updatedAt: this.now() };
    this.tasks.set(id, task);
    this.emit({ kind: "task.updated", task });
    return task;
  }

  private tasksOf(projectId: string): TaskView[] {
    return [...this.tasks.values()]
      .filter((t) => t.projectId === projectId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listTasks(projectId: string): Promise<TaskView[]> {
    return this.tasksOf(projectId);
  }
  async getTask(id: string): Promise<TaskView | undefined> {
    return this.tasks.get(id);
  }

  async patchTask(id: string, patch: Partial<TaskView>): Promise<TaskView> {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`task ${id} not found`);
    Object.assign(t, patch, { updatedAt: this.now() });
    this.tasks.set(id, t);
    this.emit({ kind: "task.updated", task: t });
    const p = this.projects.get(t.projectId);
    if (p) {
      this.recomputeProject(p);
      this.emit({ kind: "project.updated", project: p });
    }
    return t;
  }

  // ── Runs + events ─────────────────────────────────────────
  async startRun(r: Omit<RunView, "id" | "startedAt" | "endedAt" | "status">): Promise<RunView> {
    const id = randomUUID();
    const run: RunView = { ...r, id, status: RunStatus.Running, startedAt: this.now(), endedAt: null };
    this.runs.set(id, run);
    this.events.set(id, []);
    this.emit({ kind: "run.updated", run });
    return run;
  }

  async patchRun(id: string, patch: Partial<RunView>): Promise<RunView> {
    const r = this.runs.get(id);
    if (!r) throw new Error(`run ${id} not found`);
    Object.assign(r, patch);
    this.runs.set(id, r);
    this.emit({ kind: "run.updated", run: r });
    return r;
  }

  async listRuns(taskId: string): Promise<RunView[]> {
    return [...this.runs.values()]
      .filter((r) => r.taskId === taskId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
  async getRun(id: string): Promise<RunView | undefined> {
    return this.runs.get(id);
  }

  async appendEvent(runId: string, type: string, payload: Record<string, unknown>): Promise<EventView> {
    const list = this.events.get(runId) ?? [];
    const ev: EventView = { id: randomUUID(), runId, seq: list.length, type, payload, ts: this.now() };
    list.push(ev);
    this.events.set(runId, list);
    this.emit({ kind: "run.event", runId, event: ev });
    return ev;
  }
  async listEvents(runId: string): Promise<EventView[]> {
    return this.events.get(runId) ?? [];
  }

  // Convenience factory for task creation defaults.
  emptyTask(projectId: string, fields: Partial<TaskView>): NewTask {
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
      humanRequest: null,
      complexity: 3,
      priority: 0,
      model: null,
      progressCommits: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      budgetBoostMicroUsd: 0,
      ...fields,
    };
  }
}
