import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ProjectStatus, RunStatus, TaskStatus } from "../../entities/enums";
import { toMicroUsd } from "../../driver/stream-parser";
import { RunUsage, StreamEvent } from "../../driver/types";
import { pruneTaskWorktree } from "../../driver/worktree";
import { executeTask } from "../../engine/supervisor";
import { blockedTasks, readyTasks } from "../../engine/dag";
import { planRecovery } from "../../engine/reconcile";
import { decide } from "../../engine/policy";
import { AgentPort, GatePort, WorktreePort } from "../../engine/ports";
import { Budgets, DagTask, PlannedTask } from "../../engine/types";
import { AppConfig } from "../../common/env";
import { roleProfile } from "../../common/manifest";
import { IStore, STORE } from "../store/store.interface";
import { CONFIG } from "../store/store.module";
import { ProjectView, TaskView } from "../store/types";
import { AttemptResult, Dispatcher, InlineDispatcher } from "../queue/dispatcher";
import { parseRedisUrl, TaskRunner } from "../queue/task-runner";
import { Behavior, SimAgent, SimGate, buildDemoPlan, simWorktree } from "./sim";
import { ClaudeAgent, RealGate, RealWorktree, planWithAgent } from "./claude-runner";
import { ensureProjectRepo } from "./workspace";

/**
 * The orchestrator: intake → plan → schedule → one attempt at a time → merge or retry
 * with feedback, until the DAG drains or the budget runs out.
 *
 * Everything durable lives in the store; the only in-process state is which tasks are
 * currently in flight (rebuilt from the store on boot by `recover`). One attempt of
 * one task is `execOneAttempt` — the unit both dispatchers (in-process and BullMQ)
 * execute, which is what makes the queue swap invisible to the engine.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The simulation shortens the retry cap so the zero-setup demo settles in seconds. */
const SIM_MAX_ATTEMPTS = 3;
const SIM_RETRY_CAP_MS = 1200;

@Injectable()
export class OrchestratorService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(OrchestratorService.name);
  private dispatcher!: Dispatcher;
  /** Tasks handed to the dispatcher and not yet terminal — dedupes re-dispatch. */
  private readonly inflight = new Set<string>();

  constructor(
    @Inject(STORE) private readonly store: IStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    const exec = (taskId: string) => this.execOneAttempt(taskId);
    this.dispatcher =
      this.config.queue === "bullmq"
        ? new TaskRunner(parseRedisUrl(this.config.redisUrl), exec, this.config.agentConcurrency)
        : new InlineDispatcher(exec, this.config.agentConcurrency);
    await this.dispatcher.start();
    this.log.log(
      `orchestrator ready — store=${this.config.store} queue=${this.config.queue} runner=${this.config.runner} concurrency=${this.config.agentConcurrency}`,
    );
    await this.recover();
  }

  async onModuleDestroy(): Promise<void> {
    await this.dispatcher?.close();
  }

  /** Exposed for scripted/e2e runs: wait until the in-process queue is idle. */
  async drain(): Promise<void> {
    if (this.dispatcher instanceof InlineDispatcher) await this.dispatcher.drain();
  }

  // ── intake + planning ─────────────────────────────────────

  /** Intake a spec: create the project, plan it into tasks, and start the run loop. */
  async intake(name: string, spec: string, budgetUsd?: number): Promise<{ projectId: string }> {
    const budget = budgetUsd ?? this.config.maxUsdPerProject;
    const project = await this.store.createProject(name, spec, toMicroUsd(budget));
    // Planning can call a real agent, so the HTTP response must not wait on it.
    void this.planAndStart(project).catch(async (e) => {
      this.log.error(`planning failed for ${project.id}: ${(e as Error).message}`);
      await this.store
        .patchProject(project.id, { status: ProjectStatus.Failed })
        .catch(() => undefined);
    });
    return { projectId: project.id };
  }

  private async planAndStart(project: ProjectView): Promise<void> {
    const plan = await this.buildPlan(project);
    const idByKey = new Map<string, string>();
    for (const pt of plan) {
      const task = await this.store.createTask(
        this.store.emptyTask(project.id, {
          title: pt.title,
          description: pt.description,
          acceptance: pt.acceptance,
          role: pt.role,
          deps: [],
          status: TaskStatus.Planned,
        }),
      );
      idByKey.set(pt.key, task.id);
    }
    // Resolve dep keys → task ids now that all ids exist.
    for (const pt of plan) {
      const id = idByKey.get(pt.key)!;
      const deps = pt.deps.map((k) => idByKey.get(k)).filter((v): v is string => Boolean(v));
      if (deps.length) await this.store.patchTask(id, { deps });
    }

    await this.store.patchProject(project.id, { status: ProjectStatus.Running });
    await this.dispatchReady(project.id);
  }

  /** sim → the canonical demo plan; claude → the planner agent over the real spec. */
  private async buildPlan(project: ProjectView): Promise<PlannedTask[]> {
    if (this.config.runner !== "claude") return buildDemoPlan();

    const repoDir = await this.ensureRepo(project);
    this.log.log(`planning ${project.id} with the planner agent (repo: ${repoDir})`);
    const res = await planWithAgent({ spec: project.spec, repoDir });
    this.log.log(
      `planner produced ${res.plan.tasks.length} tasks ($${res.costUsd.toFixed(4)}, ${res.tokensIn}/${res.tokensOut} tokens)`,
    );
    return res.plan.tasks;
  }

  /** The target repo for real runs (created on first use, remembered on the project). */
  private async ensureRepo(project: ProjectView): Promise<string> {
    if (project.repoDir) return project.repoDir;
    const repoDir = await ensureProjectRepo(
      this.config.workspaceDir,
      project.id,
      project.name,
      project.spec,
    );
    await this.store.patchProject(project.id, { repoDir });
    return repoDir;
  }

  // ── scheduling ────────────────────────────────────────────

  private toDag(tasks: TaskView[]): DagTask[] {
    return tasks.map((t) => ({ id: t.id, deps: t.deps, status: t.status }));
  }

  /** Queue every task whose dependencies are satisfied and that isn't already running. */
  private async dispatchReady(projectId: string): Promise<void> {
    const tasks = await this.store.listTasks(projectId);
    for (const ready of readyTasks(this.toDag(tasks))) {
      if (this.inflight.has(ready.id)) continue;
      this.inflight.add(ready.id);
      await this.store.patchTask(ready.id, { status: TaskStatus.Queued });
      await this.dispatcher.enqueue(ready.id);
    }
  }

  /**
   * Snapshot recovery on boot: anything a crash left `running`/`queued` is reset and
   * re-enqueued (runs are idempotent — an interrupted attempt left only a worktree,
   * which is torn down here).
   */
  async recover(): Promise<{ requeued: number; reset: number }> {
    let requeued = 0;
    let reset = 0;
    const projects = await this.store.listProjects();
    for (const project of projects) {
      if (project.status === ProjectStatus.Done || project.status === ProjectStatus.Failed) continue;
      const tasks = await this.store.listTasks(project.id);
      const plan = planRecovery(this.toDag(tasks));

      for (const taskId of plan.resetFromRunning) {
        if (project.repoDir) {
          await pruneTaskWorktree(project.repoDir, taskId).catch((e) =>
            this.log.warn(`worktree cleanup for ${taskId} failed: ${(e as Error).message}`),
          );
        }
        await this.store.patchTask(taskId, {
          status: TaskStatus.Queued,
          feedback: "Recovered after an orchestrator restart: the interrupted attempt was discarded.",
        });
        reset++;
      }
      for (const taskId of plan.requeue) {
        if (this.inflight.has(taskId)) continue;
        this.inflight.add(taskId);
        await this.dispatcher.enqueue(taskId);
        requeued++;
      }
      // Tasks that became ready while the daemon was down.
      await this.dispatchReady(project.id);
    }
    if (requeued || reset) {
      this.log.log(`snapshot recovery: re-enqueued ${requeued} task(s), reset ${reset} interrupted run(s)`);
    }
    return { requeued, reset };
  }

  // ── one attempt ───────────────────────────────────────────

  /**
   * Run ONE attempt of a task end-to-end and persist everything about it. Returns a
   * retry delay when the policy says retry; `{}` when the task reached a terminal state.
   */
  async execOneAttempt(taskId: string): Promise<AttemptResult> {
    const task = await this.store.getTask(taskId);
    if (!task || task.status === TaskStatus.Done || task.status === TaskStatus.Failed) {
      this.inflight.delete(taskId);
      return {};
    }
    const project = await this.store.getProject(task.projectId);
    if (!project) {
      this.inflight.delete(taskId);
      return {};
    }

    // Budget check before dispatch (the same cap is re-checked after the run).
    const before = await this.store.addSpend(project.id, 0);
    if (before.exhausted) {
      await this.finishTask(task, TaskStatus.Failed, task.attempts, {
        feedback: `Project budget exhausted ($${(before.spentMicroUsd / 1e6).toFixed(4)} ≥ $${(before.budgetMicroUsd / 1e6).toFixed(2)}) — not dispatched.`,
      });
      return {};
    }

    const attempt = task.attempts + 1;
    const profile = roleProfile(task.role, {
      budgets: this.config.budgets,
      defaultModel: this.config.defaultModel,
    });
    const budgets: Budgets =
      this.config.runner === "claude"
        ? profile.budgets
        : { ...profile.budgets, maxAttempts: SIM_MAX_ATTEMPTS };

    await this.store.patchTask(taskId, { status: TaskStatus.Running });
    const run = await this.store.startRun({
      taskId,
      attempt,
      role: task.role,
      model: profile.model,
      outcome: null,
      numTurns: 0,
      durationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      gateResult: null,
    });
    await this.store.appendEvent(run.id, "system", {
      subtype: "init",
      model: profile.model,
      cwd: project.repoDir ?? `sim://workspace/${project.id}`,
      attempt,
    });

    let res: Awaited<ReturnType<typeof executeTask>>;
    try {
      const ports = await this.portsFor(project, task, run.id, attempt);
      if (this.config.runner !== "claude") {
        await this.store.appendEvent(run.id, "assistant", { text: `Working on: ${task.title}` });
        // Simulated runs are instant; a small delay makes the board watchable.
        if (this.config.simDelayMs > 0) await sleep(this.config.simDelayMs + (attempt - 1) * 200);
      }
      res = await executeTask({
        task: { id: taskId, role: task.role, priorAttempts: task.attempts },
        prompt: this.buildPrompt(task, project),
        model: profile.model,
        budgets,
        taskSpentUsd: task.costMicroUsd / 1e6,
        projectSpentUsd: before.spentMicroUsd / 1e6,
        projectBudgetUsd: project.budgetMicroUsd / 1e6,
        ports,
      });
    } catch (e) {
      return this.handleAttemptError(task, run.id, attempt, budgets, before, e as Error);
    }

    const t = res.telemetry;
    const costMicro = toMicroUsd(t.costUsd);
    const tokensIn = inputTokens(t.usage);
    await this.store.patchRun(run.id, {
      status: res.merged ? RunStatus.Success : RunStatus.Failed,
      outcome: t.outcome,
      numTurns: t.numTurns,
      durationMs: t.durationMs,
      tokensIn,
      tokensOut: t.usage.outputTokens,
      costMicroUsd: costMicro,
      gateResult: res.gate ? (res.gate as unknown as Record<string, unknown>) : null,
      endedAt: new Date().toISOString(),
    });
    if (res.gate) await this.store.appendEvent(run.id, "gate", res.gate as unknown as Record<string, unknown>);
    await this.store.appendEvent(run.id, "result", {
      outcome: t.outcome,
      subtype: t.outcome === "ok" ? "success" : t.outcome,
      total_cost_usd: t.costUsd,
      num_turns: t.numTurns,
      usage: {
        input_tokens: t.usage.inputTokens,
        cache_read_input_tokens: t.usage.cacheReadInputTokens,
        cache_creation_input_tokens: t.usage.cacheCreationInputTokens,
        output_tokens: t.usage.outputTokens,
      },
      decision: res.decision.action,
      reason: res.decision.reason,
      branch: res.branch,
    });

    // Accumulate telemetry onto the task; project spend is incremented atomically.
    const totals = {
      tokensIn: task.tokensIn + tokensIn,
      tokensOut: task.tokensOut + t.usage.outputTokens,
      costMicroUsd: task.costMicroUsd + costMicro,
    };
    const spend = await this.store.addSpend(project.id, costMicro);

    if (res.decision.action === "merge") {
      await this.finishTask(task, TaskStatus.Done, attempt, { feedback: null, ...totals });
      return {};
    }
    if (res.decision.action === "retry" && !spend.exhausted) {
      await this.store.patchTask(taskId, {
        status: TaskStatus.Queued,
        attempts: attempt,
        feedback: res.feedback,
        ...totals,
      });
      const delay = this.config.runner === "claude"
        ? res.decision.delayMs
        : Math.min(res.decision.delayMs, SIM_RETRY_CAP_MS);
      return { requeueDelayMs: delay };
    }

    const feedback = spend.exhausted
      ? `${res.feedback}\n\n[stopped] project budget exhausted ($${(spend.spentMicroUsd / 1e6).toFixed(4)} ≥ $${(spend.budgetMicroUsd / 1e6).toFixed(2)}).`
      : res.feedback;
    await this.finishTask(task, TaskStatus.Failed, attempt, { feedback, ...totals });
    return {};
  }

  /** An attempt that threw (worktree/spawn/IO failure) is still a failed attempt. */
  private async handleAttemptError(
    task: TaskView,
    runId: string,
    attempt: number,
    budgets: Budgets,
    before: { spentMicroUsd: number; budgetMicroUsd: number },
    err: Error,
  ): Promise<AttemptResult> {
    this.log.error(`attempt ${attempt} of task ${task.id} threw: ${err.message}`);
    await this.store.patchRun(runId, {
      status: RunStatus.Failed,
      outcome: "retryable",
      endedAt: new Date().toISOString(),
    });
    await this.store.appendEvent(runId, "error", { message: err.message });

    const decision = decide({
      outcome: "retryable",
      gatePassed: null,
      attempts: attempt,
      budgets,
      taskSpentUsd: task.costMicroUsd / 1e6,
      projectSpentUsd: before.spentMicroUsd / 1e6,
      projectBudgetUsd: before.budgetMicroUsd / 1e6,
    });
    const feedback = `[${decision.action}] ${decision.reason}\n\ninfrastructure error: ${err.message}`;
    if (decision.action === "retry") {
      await this.store.patchTask(task.id, {
        status: TaskStatus.Queued,
        attempts: attempt,
        feedback,
      });
      return { requeueDelayMs: decision.delayMs };
    }
    await this.finishTask(task, TaskStatus.Failed, attempt, { feedback });
    return {};
  }

  /** Persist a terminal task state, then let the DAG move on. */
  private async finishTask(
    task: TaskView,
    status: TaskStatus.Done | TaskStatus.Failed,
    attempts: number,
    patch: Partial<TaskView>,
  ): Promise<void> {
    this.inflight.delete(task.id);
    await this.store.patchTask(task.id, { status, attempts, ...patch });
    await this.afterTerminal(task.projectId);
  }

  /** Fail whatever a failed dependency blocked, dispatch what became ready, settle. */
  private async afterTerminal(projectId: string): Promise<void> {
    let tasks = await this.store.listTasks(projectId);
    for (;;) {
      const blocked = blockedTasks(this.toDag(tasks)).filter(
        (t) => t.status === TaskStatus.Planned || t.status === TaskStatus.Queued,
      );
      if (!blocked.length) break;
      for (const b of blocked) {
        this.inflight.delete(b.id);
        await this.store.patchTask(b.id, {
          status: TaskStatus.Failed,
          feedback: "Blocked: a prerequisite task failed.",
        });
      }
      tasks = await this.store.listTasks(projectId);
    }

    await this.dispatchReady(projectId);

    tasks = await this.store.listTasks(projectId);
    const settled = tasks.every((t) => t.status === TaskStatus.Done || t.status === TaskStatus.Failed);
    if (!settled || tasks.length === 0) return;
    const done = tasks.filter((t) => t.status === TaskStatus.Done).length;
    await this.store.patchProject(projectId, {
      status: done === 0 ? ProjectStatus.Failed : ProjectStatus.Done,
    });
    this.log.log(`project ${projectId} settled: ${done}/${tasks.length} tasks done`);
  }

  // ── ports (sim vs real) ───────────────────────────────────

  private async portsFor(
    project: ProjectView,
    task: TaskView,
    runId: string,
    attempt: number,
  ): Promise<{ agent: AgentPort; gate: GatePort; worktree: WorktreePort }> {
    if (this.config.runner === "claude") {
      const repoDir = await this.ensureRepo(project);
      const profile = roleProfile(task.role, {
        budgets: this.config.budgets,
        defaultModel: this.config.defaultModel,
      });
      return {
        agent: new ClaudeAgent({
          model: profile.model,
          systemPrompt: profile.systemPrompt,
          tools: profile.tools,
          onEvent: (e) => void this.recordStreamEvent(runId, e),
        }),
        gate: new RealGate("main"),
        worktree: new RealWorktree(repoDir, "main"),
      };
    }
    const { behavior, key } = simProfile(task);
    return {
      agent: new SimAgent(behavior, key, attempt),
      gate: new SimGate(behavior, key, attempt),
      worktree: simWorktree,
    };
  }

  /** Persist a stream-json event as a compact transcript entry (payloads are bounded). */
  private async recordStreamEvent(runId: string, e: StreamEvent): Promise<void> {
    try {
      await this.store.appendEvent(runId, String(e.type ?? "event"), compactEvent(e));
    } catch (err) {
      this.log.warn(`dropping transcript event: ${(err as Error).message}`);
    }
  }

  private buildPrompt(task: TaskView, project: ProjectView): string {
    const fb = task.feedback ? `\n\n## Prior attempt feedback (fix this)\n\n${task.feedback}` : "";
    const contract =
      this.config.runner === "claude"
        ? [
            "",
            "## How this run is accepted",
            "",
            `You are on branch \`task/${task.id}\` in an isolated git worktree of the project repo.`,
            "Implement the task fully, then **commit your work** (`git add -A && git commit -m ...`).",
            "The orchestrator then runs the gate (commit check → typecheck → lint → test → build,",
            "whichever the repo defines) and merges the branch only if every stage is green.",
            "Do not push, do not touch another task's files, and do not weaken tests or types to pass.",
          ].join("\n")
        : "";
    return [
      `# Project: ${project.name}`,
      "",
      `## Task: ${task.title}`,
      "",
      task.description,
      "",
      `## Acceptance criteria`,
      "",
      task.acceptance || "(none given — use your judgment and state what you verified)",
      contract,
      fb,
    ].join("\n");
  }
}

/**
 * Input tokens a run consumed, cache included. The CLI reports fresh input separately
 * from cache reads/creation, and on a real coding run the cache dwarfs the rest — a
 * board showing only `input_tokens` would read as "54 tokens in" for a 12-turn run.
 */
function inputTokens(usage: RunUsage): number {
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
}

/** Keep transcript payloads small and useful: type/subtype + a text or tool summary. */
export function compactEvent(e: StreamEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (e.subtype) out.subtype = e.subtype;
  const message = e.message as { content?: unknown; model?: string } | undefined;
  if (message?.model) out.model = message.model;
  const content = message?.content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const tools: string[] = [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
      if (block?.type === "tool_use" && typeof block.name === "string") tools.push(block.name);
    }
    if (texts.length) out.text = texts.join("\n").slice(0, 2000);
    if (tools.length) out.tools = tools;
  } else if (typeof e.result === "string") {
    out.text = e.result.slice(0, 2000);
  }
  if (typeof e.total_cost_usd === "number") out.total_cost_usd = e.total_cost_usd;
  if (typeof e.num_turns === "number") out.num_turns = e.num_turns;
  if (e.usage) out.usage = e.usage;
  return out;
}

/**
 * Which simulated behavior a demo task carries. Derived from the plan by title so it
 * survives a restart (the demo's scripted 429 / gate failure / security block stay put
 * even when the state comes back from Postgres).
 */
function simProfile(task: TaskView): { behavior: Behavior; key: string } {
  const match = buildDemoPlan().find((p) => p.title === task.title);
  return { behavior: match?.behavior ?? "normal", key: match?.key ?? (task.title || task.id) };
}
