import { EventEmitter } from "node:events";
import { DataSource, Repository } from "typeorm";
import { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity";
import { Event } from "../../entities/event.entity";
import { Project } from "../../entities/project.entity";
import { Run } from "../../entities/run.entity";
import { Task } from "../../entities/task.entity";
import {
  AgentRole,
  ProjectStatus,
  RunStatus,
  TaskStatus,
} from "../../entities/enums";
import { EventView, ProjectView, RunView, StoreEvent, TaskView } from "./types";

/**
 * Postgres-backed store (TypeORM) — the production persistence behind the same event
 * surface the in-memory StoreService exposes. Money/token bigints are normalized to
 * numbers at the boundary (pg returns strings, pg-mem returns numbers). Validated
 * against pg-mem in test/typeorm-store.test.ts, so it needs no live DB to verify.
 *
 * Methods are async (unlike the sync demo store); wiring it into the live loop means
 * awaiting the store — tracked as the next step in .claude/TASKS.md.
 */
const n = (v: unknown): number => (v == null ? 0 : Number(v));
const iso = (d: Date | string): string => (typeof d === "string" ? d : d.toISOString());

export class TypeOrmStore {
  private readonly bus = new EventEmitter();
  private readonly projects: Repository<Project>;
  private readonly tasks: Repository<Task>;
  private readonly runs: Repository<Run>;
  private readonly events: Repository<Event>;

  constructor(private readonly ds: DataSource) {
    this.bus.setMaxListeners(1000);
    this.projects = ds.getRepository(Project);
    this.tasks = ds.getRepository(Task);
    this.runs = ds.getRepository(Run);
    this.events = ds.getRepository(Event);
  }

  on(fn: (e: StoreEvent) => void): () => void {
    this.bus.on("event", fn);
    return () => this.bus.off("event", fn);
  }
  private emit(e: StoreEvent) {
    this.bus.emit("event", e);
  }

  // ── mapping ───────────────────────────────────────────────
  private taskView(t: Task): TaskView {
    return {
      id: t.id,
      projectId: t.projectId,
      title: t.title,
      description: t.description,
      acceptance: t.acceptance,
      role: t.role,
      status: t.status,
      attempts: t.attempts,
      deps: t.deps ?? [],
      feedback: t.feedback,
      tokensIn: n(t.tokensIn),
      tokensOut: n(t.tokensOut),
      costMicroUsd: n(t.costMicroUsd),
      createdAt: iso(t.createdAt),
      updatedAt: iso(t.updatedAt),
    };
  }
  private async projectView(p: Project): Promise<ProjectView> {
    const tasks = await this.tasks.find({ where: { projectId: p.id } });
    const done = tasks.filter((t) => t.status === TaskStatus.Done).length;
    const failed = tasks.filter((t) => t.status === TaskStatus.Failed).length;
    return {
      id: p.id,
      name: p.name,
      spec: p.spec,
      status: p.status,
      progress: tasks.length ? done / tasks.length : 0,
      taskCount: tasks.length,
      doneCount: done,
      failedCount: failed,
      tokensIn: tasks.reduce((s, t) => s + n(t.tokensIn), 0),
      tokensOut: tasks.reduce((s, t) => s + n(t.tokensOut), 0),
      costMicroUsd: tasks.reduce((s, t) => s + n(t.costMicroUsd), 0),
      budgetMicroUsd: n(p.budgetMicroUsd),
      createdAt: iso(p.createdAt),
      updatedAt: iso(p.updatedAt),
    };
  }
  private runView(r: Run): RunView {
    return {
      id: r.id,
      taskId: r.taskId,
      attempt: r.attempt,
      role: r.role,
      model: r.model,
      status: r.status,
      outcome: r.outcome,
      numTurns: r.numTurns,
      durationMs: r.durationMs,
      tokensIn: n(r.tokensIn),
      tokensOut: n(r.tokensOut),
      costMicroUsd: n(r.costMicroUsd),
      gateResult: (r.gateResult as Record<string, unknown> | null) ?? null,
      startedAt: iso(r.startedAt),
      endedAt: r.endedAt ? iso(r.endedAt) : null,
    };
  }

  // ── projects ──────────────────────────────────────────────
  async createProject(name: string, spec: string, budgetMicroUsd: number): Promise<ProjectView> {
    const p = await this.projects.save(
      this.projects.create({ name, spec, status: ProjectStatus.Planning, budgetMicroUsd: String(budgetMicroUsd) }),
    );
    const view = await this.projectView(p);
    this.emit({ kind: "project.updated", project: view });
    return view;
  }
  async listProjects(): Promise<ProjectView[]> {
    const ps = await this.projects.find({ order: { createdAt: "DESC" } });
    return Promise.all(ps.map((p) => this.projectView(p)));
  }
  async getProject(id: string): Promise<ProjectView | undefined> {
    const p = await this.projects.findOne({ where: { id } });
    return p ? this.projectView(p) : undefined;
  }
  async patchProject(id: string, patch: Partial<Project>): Promise<ProjectView> {
    await this.projects.update(id, patch as QueryDeepPartialEntity<Project>);
    const view = await this.getProject(id);
    if (!view) throw new Error(`project ${id} not found`);
    this.emit({ kind: "project.updated", project: view });
    return view;
  }

  // ── tasks ─────────────────────────────────────────────────
  async createTask(t: Partial<Task> & { projectId: string; title: string; description: string }): Promise<TaskView> {
    const task = await this.tasks.save(
      this.tasks.create({
        role: AgentRole.Backend,
        status: TaskStatus.Planned,
        acceptance: "",
        deps: [],
        ...t,
      }),
    );
    const view = this.taskView(task);
    this.emit({ kind: "task.updated", task: view });
    return view;
  }
  async listTasks(projectId: string): Promise<TaskView[]> {
    const ts = await this.tasks.find({ where: { projectId }, order: { createdAt: "ASC" } });
    return ts.map((t) => this.taskView(t));
  }
  async getTask(id: string): Promise<TaskView | undefined> {
    const t = await this.tasks.findOne({ where: { id } });
    return t ? this.taskView(t) : undefined;
  }
  async patchTask(id: string, patch: Partial<Task>): Promise<TaskView> {
    await this.tasks.update(id, patch as QueryDeepPartialEntity<Task>);
    const t = await this.tasks.findOne({ where: { id } });
    if (!t) throw new Error(`task ${id} not found`);
    const view = this.taskView(t);
    this.emit({ kind: "task.updated", task: view });
    // keep project aggregates fresh
    const p = await this.projects.findOne({ where: { id: t.projectId } });
    if (p) this.emit({ kind: "project.updated", project: await this.projectView(p) });
    return view;
  }

  // ── runs + events ─────────────────────────────────────────
  async startRun(r: Partial<Run> & { taskId: string; attempt: number; role: AgentRole }): Promise<RunView> {
    const run = await this.runs.save(this.runs.create({ status: RunStatus.Running, ...r }));
    const view = this.runView(run);
    this.emit({ kind: "run.updated", run: view });
    return view;
  }
  async patchRun(id: string, patch: Partial<Run>): Promise<RunView> {
    await this.runs.update(id, patch as QueryDeepPartialEntity<Run>);
    const run = await this.runs.findOne({ where: { id } });
    if (!run) throw new Error(`run ${id} not found`);
    const view = this.runView(run);
    this.emit({ kind: "run.updated", run: view });
    return view;
  }
  async listRuns(taskId: string): Promise<RunView[]> {
    const rs = await this.runs.find({ where: { taskId }, order: { startedAt: "ASC" } });
    return rs.map((r) => this.runView(r));
  }

  async appendEvent(runId: string, type: string, payload: Record<string, unknown>): Promise<EventView> {
    const seq = await this.events.count({ where: { runId } });
    const ev = await this.events.save(this.events.create({ runId, seq, type, payload }));
    const view: EventView = { id: ev.id, runId, seq, type, payload, ts: iso(ev.ts) };
    this.emit({ kind: "run.event", runId, event: view });
    return view;
  }
  async listEvents(runId: string): Promise<EventView[]> {
    const es = await this.events.find({ where: { runId }, order: { seq: "ASC" } });
    return es.map((e) => ({ id: e.id, runId: e.runId, seq: e.seq, type: e.type, payload: e.payload, ts: iso(e.ts) }));
  }
}
