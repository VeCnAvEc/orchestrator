import { EventEmitter } from "node:events";
import { DataSource, In, Repository } from "typeorm";
import { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity";
import { Event } from "../../entities/event.entity";
import { Project } from "../../entities/project.entity";
import { ProjectSkill } from "../../entities/project-skill.entity";
import { Run } from "../../entities/run.entity";
import { Task } from "../../entities/task.entity";
import {
  AgentRole,
  ProjectStatus,
  RunStatus,
  TaskStatus,
} from "../../entities/enums";
import { EventView, ProjectSkillView, ProjectView, RunView, StoreEvent, TaskView } from "./types";
import { IStore, NewProjectSkill, NewTask, SpendState } from "./store.interface";

/**
 * Postgres-backed store (TypeORM) — the production persistence behind the same event
 * surface the in-memory StoreService exposes. Money/token bigints are normalized to
 * numbers at the boundary (pg returns strings, pg-mem returns numbers); callers only
 * ever see the plain view models.
 *
 * Validated against pg-mem in test/typeorm-store.test.ts, so it needs no live DB to
 * verify, and driven for real by `STORE=postgres`.
 */
const n = (v: unknown): number => (v == null ? 0 : Number(v));
const iso = (d: Date | string): string => (typeof d === "string" ? d : d.toISOString());
/** bigint columns are strings in pg; accept either shape from callers. */
const big = (v: number | string | undefined): string | undefined =>
  v === undefined ? undefined : String(v);

export class TypeOrmStore implements IStore {
  private readonly bus = new EventEmitter();
  private readonly projects: Repository<Project>;
  private readonly tasks: Repository<Task>;
  private readonly runs: Repository<Run>;
  private readonly events: Repository<Event>;
  private readonly skills: Repository<ProjectSkill>;

  constructor(private readonly ds: DataSource) {
    this.bus.setMaxListeners(1000);
    this.skills = ds.getRepository(ProjectSkill);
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
      humanRequest: t.humanRequest ?? null,
      complexity: t.complexity,
      priority: t.priority,
      model: t.model ?? null,
      progressCommits: t.progressCommits,
      tokensIn: n(t.tokensIn),
      tokensOut: n(t.tokensOut),
      costMicroUsd: n(t.costMicroUsd),
      budgetBoostMicroUsd: n(t.budgetBoostMicroUsd),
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
      repoDir: p.repoDir ?? null,
      baseBranch: p.baseBranch ?? null,
      planMode: (p.planMode as ProjectView["planMode"]) ?? null,
      changeSlug: p.changeSlug ?? null,
      allowPush: Boolean(p.allowPush),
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
      this.projects.create({
        name,
        spec,
        status: ProjectStatus.Planning,
        budgetMicroUsd: String(budgetMicroUsd),
      }),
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
  async patchProject(id: string, patch: Partial<ProjectView>): Promise<ProjectView> {
    const entityPatch: QueryDeepPartialEntity<Project> = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.spec !== undefined ? { spec: patch.spec } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
      ...(patch.repoDir !== undefined ? { repoDir: patch.repoDir } : {}),
      ...(patch.baseBranch !== undefined ? { baseBranch: patch.baseBranch } : {}),
      ...(patch.planMode !== undefined ? { planMode: patch.planMode } : {}),
      ...(patch.changeSlug !== undefined ? { changeSlug: patch.changeSlug } : {}),
      ...(patch.allowPush !== undefined ? { allowPush: patch.allowPush } : {}),
      ...(patch.budgetMicroUsd !== undefined ? { budgetMicroUsd: big(patch.budgetMicroUsd) } : {}),
    };
    if (Object.keys(entityPatch).length) await this.projects.update(id, entityPatch);
    const view = await this.getProject(id);
    if (!view) throw new Error(`project ${id} not found`);
    this.emit({ kind: "project.updated", project: view });
    return view;
  }

  async deleteProject(id: string): Promise<void> {
    // Delete children before the project in one transaction (works regardless of FK cascade).
    await this.ds.transaction(async (m) => {
      const taskIds = (await m.getRepository(Task).find({ where: { projectId: id }, select: { id: true } })).map(
        (t) => t.id,
      );
      if (taskIds.length) {
        const runIds = (
          await m.getRepository(Run).find({ where: { taskId: In(taskIds) }, select: { id: true } })
        ).map((r) => r.id);
        if (runIds.length) await m.getRepository(Event).delete({ runId: In(runIds) });
        await m.getRepository(Run).delete({ taskId: In(taskIds) });
        await m.getRepository(Task).delete({ projectId: id });
      }
      await m.getRepository(ProjectSkill).delete({ projectId: id });
      await m.getRepository(Project).delete({ id });
    });
  }

  // ── project skills ────────────────────────────────────────
  private skillView(s: ProjectSkill): ProjectSkillView {
    return {
      id: s.id,
      projectId: s.projectId,
      name: s.name,
      source: s.source === "custom" ? "custom" : "library",
      content: s.content ?? null,
      roles: (s.roles ?? []) as AgentRole[],
      createdAt: iso(s.createdAt),
    };
  }

  async listProjectSkills(projectId: string): Promise<ProjectSkillView[]> {
    const rows = await this.skills.find({ where: { projectId }, order: { createdAt: "ASC" } });
    return rows.map((s) => this.skillView(s));
  }

  /** Replace the set in one transaction, so a failed write cannot leave it half-applied. */
  async setProjectSkills(projectId: string, skills: NewProjectSkill[]): Promise<ProjectSkillView[]> {
    if (!(await this.projects.findOne({ where: { id: projectId }, select: { id: true } }))) {
      throw new Error(`project ${projectId} not found`);
    }
    await this.ds.transaction(async (m) => {
      const repo = m.getRepository(ProjectSkill);
      await repo.delete({ projectId });
      if (skills.length) {
        await repo.save(
          skills.map((s) =>
            repo.create({
              projectId,
              name: s.name,
              source: s.source,
              content: s.content ?? null,
              roles: s.roles ?? [],
            }),
          ),
        );
      }
    });
    return this.listProjectSkills(projectId);
  }

  /**
   * Transactional project budget: one atomic `UPDATE ... RETURNING` increments the
   * spend counter and hands back the post-increment state, so two agents finishing at
   * the same time can never both read a stale "budget left" and slip past the cap.
   */
  // `offTask` is meaningful only for the in-memory store: here one counter carries every
  // dollar the project spends, whether or not a task owns it.
  async addSpend(projectId: string, deltaMicroUsd: number): Promise<SpendState> {
    type SpendRow = { spentMicroUsd: string | number; budgetMicroUsd: string | number };
    const result = (await this.ds.query(
      `UPDATE "project"
          SET "spentMicroUsd" = "spentMicroUsd" + $1,
              "updatedAt" = now()
        WHERE "id" = $2
      RETURNING "spentMicroUsd", "budgetMicroUsd"`,
      [Math.round(deltaMicroUsd), projectId],
    )) as SpendRow[] | [SpendRow[], number];
    // pg returns the rows; some drivers (and pg-mem) return [rows, affectedCount].
    const rows: SpendRow[] = Array.isArray(result[0]) ? (result[0] as SpendRow[]) : (result as SpendRow[]);
    const row = rows[0];
    if (!row) throw new Error(`project ${projectId} not found`);
    const spent = n(row.spentMicroUsd);
    const budget = n(row.budgetMicroUsd);
    return { spentMicroUsd: spent, budgetMicroUsd: budget, exhausted: budget > 0 && spent >= budget };
  }

  // ── tasks ─────────────────────────────────────────────────
  async createTask(t: NewTask): Promise<TaskView> {
    const task = await this.tasks.save(
      this.tasks.create({
        projectId: t.projectId,
        title: t.title,
        description: t.description,
        acceptance: t.acceptance ?? "",
        role: t.role ?? AgentRole.Backend,
        status: t.status ?? TaskStatus.Planned,
        attempts: t.attempts ?? 0,
        deps: t.deps ?? [],
        feedback: t.feedback ?? null,
        humanRequest: t.humanRequest ?? null,
        complexity: t.complexity ?? 3,
        priority: t.priority ?? 0,
        model: t.model ?? null,
        progressCommits: t.progressCommits ?? 0,
        tokensIn: big(t.tokensIn ?? 0),
        tokensOut: big(t.tokensOut ?? 0),
        costMicroUsd: big(t.costMicroUsd ?? 0),
        budgetBoostMicroUsd: big(t.budgetBoostMicroUsd ?? 0),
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
  async patchTask(id: string, patch: Partial<TaskView>): Promise<TaskView> {
    const entityPatch: QueryDeepPartialEntity<Task> = {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.acceptance !== undefined ? { acceptance: patch.acceptance } : {}),
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
      ...(patch.deps !== undefined ? { deps: patch.deps } : {}),
      ...(patch.feedback !== undefined ? { feedback: patch.feedback } : {}),
      // Without these three a live complexity change, the auto-escalation bump and the
      // progress marker were silently dropped under STORE=postgres (they only ever
      // worked in the in-memory store, which assigns the whole patch).
      ...(patch.complexity !== undefined ? { complexity: patch.complexity } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.progressCommits !== undefined ? { progressCommits: patch.progressCommits } : {}),
      ...(patch.humanRequest !== undefined ? { humanRequest: patch.humanRequest } : {}),
      ...(patch.tokensIn !== undefined ? { tokensIn: big(patch.tokensIn) } : {}),
      ...(patch.tokensOut !== undefined ? { tokensOut: big(patch.tokensOut) } : {}),
      ...(patch.costMicroUsd !== undefined ? { costMicroUsd: big(patch.costMicroUsd) } : {}),
      ...(patch.budgetBoostMicroUsd !== undefined
        ? { budgetBoostMicroUsd: big(patch.budgetBoostMicroUsd) }
        : {}),
    };
    if (Object.keys(entityPatch).length) await this.tasks.update(id, entityPatch);
    const t = await this.tasks.findOne({ where: { id } });
    if (!t) throw new Error(`task ${id} not found`);
    const view = this.taskView(t);
    this.emit({ kind: "task.updated", task: view });
    // keep project aggregates fresh on the live board
    const p = await this.projects.findOne({ where: { id: t.projectId } });
    if (p) this.emit({ kind: "project.updated", project: await this.projectView(p) });
    return view;
  }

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

  // ── runs + events ─────────────────────────────────────────
  async startRun(r: Omit<RunView, "id" | "startedAt" | "endedAt" | "status">): Promise<RunView> {
    const run = await this.runs.save(
      this.runs.create({
        taskId: r.taskId,
        attempt: r.attempt,
        role: r.role,
        model: r.model ?? null,
        status: RunStatus.Running,
        outcome: r.outcome ?? null,
        numTurns: r.numTurns ?? 0,
        durationMs: r.durationMs ?? 0,
        tokensIn: big(r.tokensIn ?? 0),
        tokensOut: big(r.tokensOut ?? 0),
        costMicroUsd: big(r.costMicroUsd ?? 0),
        gateResult: r.gateResult ?? null,
      }),
    );
    const view = this.runView(run);
    this.emit({ kind: "run.updated", run: view });
    return view;
  }
  async patchRun(id: string, patch: Partial<RunView>): Promise<RunView> {
    // `gateResult` is an opaque jsonb blob; TypeORM's deep-partial type can't express
    // that, so the patch is assembled plainly and cast once at the update call.
    const entityPatch: Record<string, unknown> = {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.numTurns !== undefined ? { numTurns: patch.numTurns } : {}),
      ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
      ...(patch.tokensIn !== undefined ? { tokensIn: big(patch.tokensIn) } : {}),
      ...(patch.tokensOut !== undefined ? { tokensOut: big(patch.tokensOut) } : {}),
      ...(patch.costMicroUsd !== undefined ? { costMicroUsd: big(patch.costMicroUsd) } : {}),
      ...(patch.gateResult !== undefined ? { gateResult: patch.gateResult } : {}),
      ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt ? new Date(patch.endedAt) : null } : {}),
    };
    if (Object.keys(entityPatch).length) {
      await this.runs.update(id, entityPatch as QueryDeepPartialEntity<Run>);
    }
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
  async getRun(id: string): Promise<RunView | undefined> {
    const r = await this.runs.findOne({ where: { id } });
    return r ? this.runView(r) : undefined;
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
