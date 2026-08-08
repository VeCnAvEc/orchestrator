import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AgentRole, ProjectStatus, RunStatus, TaskStatus } from "../../entities/enums";
import { runAgent } from "../../driver/claude-driver";
import { toMicroUsd } from "../../driver/stream-parser";
import { RunUsage, StreamEvent } from "../../driver/types";
import { git, pruneTaskWorktree, Worktree } from "../../driver/worktree";
import { withRepoLock } from "../../driver/repo-lock";
import { executeTask } from "../../engine/supervisor";
import { blockedTasks, readyTasks } from "../../engine/dag";
import { planRecovery } from "../../engine/reconcile";
import { decide } from "../../engine/policy";
import { escalationContract, HumanRequest } from "../../engine/human";
import { asComplexity, Complexity, estimateProjectCostUsd, nextTier, tierBudgets } from "../../engine/complexity";
import { AgentPort, GatePort, WorktreePort } from "../../engine/ports";
import { Budgets, DagTask, Plan, PlanMode } from "../../engine/types";
import { AppConfig, repoRoot } from "../../common/env";
import { RoleProfile, roleProfile } from "../../common/manifest";
import { attemptMemory, MemoryPort, renderMemory } from "../../memory";
import { makeRedactor, redactDeep, Redactor } from "../../common/redact";
import { CredentialsService } from "../../credentials/credentials.service";
import { materializeGrants, MaterializedCredentials } from "../../credentials/agent-env";
import { projectSkillsFor } from "../skills/project-skills";
import { IStore, NewProjectSkill, STORE } from "../store/store.interface";
import { CONFIG, MEMORY } from "../store/store.module";
import { ProjectView, TaskView } from "../store/types";
import { AttemptResult, Dispatcher, InlineDispatcher } from "../queue/dispatcher";
import { parseRedisUrl, TaskRunner } from "../queue/task-runner";
import { Behavior, SimAgent, SimGate, buildDemoPlan, simWorktree } from "./sim";
import { ClaudeAgent, RealGate, RealWorktree, planWithAgent } from "./claude-runner";
import {
  AdoptedRepo,
  adoptRepo,
  archiveChange,
  branchSummary,
  changePath,
  changeSlug,
  commitChangeProposal,
  ensureProjectRepo,
  readConstitution,
  RepoAdoptionError,
  summarizeRepo,
} from "./workspace";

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

/** A secret an operator obtained by hand and handed back through the "needs you" lane. */
export interface OperatorCredential {
  name: string;
  value: string;
  kind?: "env" | "ssh";
  roles?: string[];
}

@Injectable()
export class OrchestratorService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(OrchestratorService.name);
  private dispatcher!: Dispatcher;
  /** Tasks handed to the dispatcher and not yet terminal — dedupes re-dispatch. */
  private readonly inflight = new Set<string>();
  /** Per-run secret scrubber, built from the credentials that run was granted. */
  private readonly redactors = new Map<string, Redactor>();
  /** Live agent runs, so an operator stopping a project can actually kill them. */
  private readonly running = new Map<string, AbortController>(); // taskId -> controller

  constructor(
    @Inject(STORE) private readonly store: IStore,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(MEMORY) private readonly memory: MemoryPort,
    private readonly credentials: CredentialsService,
  ) {}

  async onModuleInit(): Promise<void> {
    const exec = (taskId: string) => this.execOneAttempt(taskId);
    this.dispatcher =
      this.config.queue === "bullmq"
        ? new TaskRunner(parseRedisUrl(this.config.redisUrl), exec, this.config.agentConcurrency)
        : new InlineDispatcher(exec, this.config.agentConcurrency);
    await this.dispatcher.start();
    this.log.log(
      `orchestrator ready — store=${this.config.store} queue=${this.config.queue} runner=${this.config.runner} ` +
        `memory=${this.memory.kind} concurrency=${this.config.agentConcurrency}`,
    );
    await this.recover();
  }

  async onModuleDestroy(): Promise<void> {
    await this.dispatcher?.close();
    await this.memory?.close();
  }

  /** Exposed for scripted/e2e runs: wait until the in-process queue is idle. */
  async drain(): Promise<void> {
    if (this.dispatcher instanceof InlineDispatcher) await this.dispatcher.drain();
  }

  // ── intake + planning ─────────────────────────────────────

  /** Intake a spec: create the project, plan it into tasks, and start the run loop. */
  async intake(
    name: string,
    spec: string,
    budgetUsd?: number,
    options: { repoDir?: string; skills?: NewProjectSkill[] } = {},
  ): Promise<{ projectId: string }> {
    const budget = budgetUsd ?? this.config.maxUsdPerProject;
    const project = await this.store.createProject(name, spec, toMicroUsd(budget));

    // Skills are stored BEFORE planning starts — the planner is bound by them too, and
    // planning is kicked off (unawaited) a few lines down.
    if (options.skills?.length) await this.store.setProjectSkills(project.id, options.skills);

    // Brownfield: validate the repo synchronously so a bad path is a 400, not a
    // project that quietly fails to plan.
    if (options.repoDir) await this.adoptExisting(project, options.repoDir);

    // Planning can call a real agent, so the HTTP response must not wait on it.
    void this.planAndStart(project.id).catch(async (e) => {
      this.log.error(`planning failed for ${project.id}: ${(e as Error).message}`);
      await this.store
        .patchProject(project.id, { status: ProjectStatus.Failed })
        .catch(() => undefined);
    });
    return { projectId: project.id };
  }

  private async planAndStart(projectId: string): Promise<void> {
    // Reload: intake may have just adopted a repo onto the project.
    const project = await this.store.getProject(projectId);
    if (!project) return;
    const plan = await this.buildPlan(project);
    const idByKey = new Map<string, string>();
    for (const pt of plan.tasks) {
      // A task the planner flagged as human-required is born parked: dispatching an
      // agent at a bot token or an app review only burns retries it can never pass.
      const task = await this.store.createTask(
        this.store.emptyTask(project.id, {
          title: pt.title,
          description: pt.description,
          acceptance: pt.acceptance,
          role: pt.role,
          deps: [],
          status: pt.humanRequest ? TaskStatus.NeedsHuman : TaskStatus.Planned,
          humanRequest: pt.humanRequest ?? null,
          complexity: pt.complexity,
          priority: pt.priority,
        }),
      );
      idByKey.set(pt.key, task.id);
    }
    // Resolve dep keys → task ids now that all ids exist.
    for (const pt of plan.tasks) {
      const id = idByKey.get(pt.key)!;
      const deps = pt.deps.map((k) => idByKey.get(k)).filter((v): v is string => Boolean(v));
      if (deps.length) await this.store.patchTask(id, { deps });
    }

    // Honest, strict up-front budget estimate: worst case is every task hitting its tier's
    // money cap. We report it against the project budget as a WARNING — it never throttles
    // or blocks execution, it just tells the operator the truth before the run burns money.
    const worstCaseUsd = estimateProjectCostUsd(plan.tasks.map((t) => t.complexity));
    const budgetUsd = project.budgetMicroUsd / 1e6;
    const short = budgetUsd > 0 && worstCaseUsd > budgetUsd;
    this.log.log(
      `budget estimate for ${project.id}: worst case up to $${worstCaseUsd.toFixed(2)} across ` +
        `${plan.tasks.length} tasks; project budget $${budgetUsd.toFixed(2)}` +
        (short
          ? ` — WARNING: the budget may be too low by ~$${(worstCaseUsd - budgetUsd).toFixed(2)}; the run will proceed and will stop tasks if it hits the cap.`
          : ` — within budget.`),
    );

    await this.store.patchProject(project.id, { status: ProjectStatus.Running });
    await this.dispatchReady(project.id);
    // A plan can start out with nothing an agent may run — every first task waiting on a
    // human. Settle once here so it says so immediately instead of after the first task
    // happens to finish (which, in that plan, never happens).
    await this.afterTerminal(project.id);
  }

  /** sim → the canonical demo plan; claude → the planner agent over the real spec. */
  private async buildPlan(project: ProjectView): Promise<Plan> {
    if (this.config.runner !== "claude") return { tasks: buildDemoPlan() };

    const target = await this.ensureRepo(project);
    const mode: PlanMode = target.brownfield ? "delta" : "greenfield";
    const constitution = await readConstitution(target.repoDir);
    const repoSummary = mode === "delta" ? await summarizeRepo(target.repoDir) : undefined;
    await this.store.patchProject(project.id, { planMode: mode });

    this.log.log(`planning ${project.id} (${mode}) with the planner agent — repo ${target.repoDir}`);
    // The planner is told what one task may cost, so it splits work that cannot fit.
    const taskBudgets = roleProfile(AgentRole.Backend, {
      budgets: this.config.budgets,
      defaultModel: this.config.defaultModel,
    }).budgets;
    const args = {
      spec: project.spec,
      repoDir: target.repoDir,
      mode,
      constitution,
      repoSummary,
      budgets: { maxTurns: taskBudgets.maxTurns, maxUsdPerTask: taskBudgets.maxUsdPerTask },
      // The planner is bound by the project's skills too: they are what "how we build
      // things here" means, and it is the planner that decides what the tasks are.
      projectSkills: projectSkillsFor(
        await this.store.listProjectSkills(project.id).catch(() => []),
        AgentRole.Planner,
      ),
    };
    // Planning happens once per project and everything downstream depends on it, so an
    // experimental planner model (see `fable` in agents/manifest.json) gets exactly one
    // shot: if it stalls, is throttled or returns something unparseable, the role's
    // fallback model plans instead rather than the project dying at intake.
    const planner = roleProfile(AgentRole.Planner);
    const res = await planWithAgent(args).catch(async (e: Error) => {
      if (!planner.fallbackModel) throw e;
      this.log.warn(
        `planner model ${planner.model} failed (${e.message.slice(0, 200)}) — retrying on ${planner.fallbackModel}`,
      );
      return planWithAgent({ ...args, model: planner.fallbackModel });
    });
    this.log.log(
      `planner produced ${res.plan.tasks.length} tasks ($${res.costUsd.toFixed(4)}, ${res.tokensIn}/${res.tokensOut} tokens)`,
    );

    // Planning is the project's money like any attempt's, so the cap has to see it. It was
    // logged and then dropped: the spend counter every budget check reads only ever moved
    // from `execOneAttempt`, so a project's very first agent run was free as far as the cap
    // was concerned. Charged here rather than inside `planWithAgent` — the planner is also
    // reachable from tests and from the fallback retry, and only the orchestrator knows
    // which project is paying.
    const spend = await this.store.addSpend(project.id, toMicroUsd(res.costUsd), true);
    if (spend.exhausted) {
      this.log.warn(
        `project ${project.id}: planning alone reached the budget ` +
          `($${(spend.spentMicroUsd / 1e6).toFixed(4)} ≥ $${(spend.budgetMicroUsd / 1e6).toFixed(2)})`,
      );
    }

    // Delta mode: the change proposal is the spec of record and lands in the repo
    // BEFORE any code — spec first, then the code that implements it.
    if (mode === "delta" && res.plan.proposal) {
      const slug = changeSlug(project.name, project.id);
      await withRepoLock(target.repoDir, () =>
        commitChangeProposal(target.repoDir, slug, res.plan.proposal!),
      );
      await this.store.patchProject(project.id, { changeSlug: slug });
      this.log.log(`committed change proposal ${changePath(slug)}`);
    }
    return res.plan;
  }

  /**
   * The target repo for real runs. Either an existing repository the caller handed us
   * (brownfield — validated, never edited outside worktrees) or a fresh one bootstrapped
   * in the workspace.
   */
  private async ensureRepo(project: ProjectView): Promise<AdoptedRepo> {
    if (project.repoDir) {
      const known = await adoptRepo(project.repoDir, repoRoot).catch(
        () => ({ repoDir: project.repoDir!, base: project.baseBranch ?? "main", brownfield: true }) as AdoptedRepo,
      );
      return { ...known, base: project.baseBranch ?? known.base };
    }
    const repoDir = await ensureProjectRepo(
      this.config.workspaceDir,
      project.id,
      project.name,
      project.spec,
    );
    await this.store.patchProject(project.id, { repoDir, baseBranch: "main" });
    return { repoDir, base: "main", brownfield: false };
  }

  /** Adopt an existing repository as the project's target (brownfield intake). */
  private async adoptExisting(project: ProjectView, repoDir: string): Promise<void> {
    if (!this.config.allowExternalRepos) {
      throw new RepoAdoptionError("adopting external repositories is disabled (ALLOW_EXTERNAL_REPOS=false)");
    }
    const adopted = await adoptRepo(repoDir, repoRoot);
    await this.store.patchProject(project.id, {
      repoDir: adopted.repoDir,
      baseBranch: adopted.base,
      planMode: adopted.brownfield ? "delta" : "greenfield",
    });
    this.log.log(`adopted repo ${adopted.repoDir} (base ${adopted.base}, ${adopted.brownfield ? "brownfield" : "empty"})`);
  }

  /**
   * Stop a project: no further dispatch, kill whatever is running now, and put its
   * queued work back to `planned` so `resume` can pick it up. An agent killed this way
   * keeps its committed work on the task branch — resuming continues from there rather
   * than paying for the same work twice.
   */
  async stop(projectId: string): Promise<{ stopped: number }> {
    const project = await this.store.getProject(projectId);
    if (!project) throw new Error(`project ${projectId} not found`);
    await this.store.patchProject(projectId, { status: ProjectStatus.Paused });

    const tasks = await this.store.listTasks(projectId);
    let stopped = 0;
    for (const task of tasks) {
      const controller = this.running.get(task.id);
      if (controller) {
        controller.abort();
        stopped++;
      }
      this.inflight.delete(task.id);
      if (task.status === TaskStatus.Queued) {
        await this.store.patchTask(task.id, { status: TaskStatus.Planned });
      }
    }
    this.log.log(`project ${projectId} stopped (${stopped} run(s) killed)`);
    return { stopped };
  }

  /**
   * Delete a project for good: stop any live runs, drop its rows (tasks/runs/events), and
   * remove its workspace repo from disk. Idempotent-ish — a missing project throws upstream.
   */
  async deleteProject(projectId: string): Promise<void> {
    const project = await this.store.getProject(projectId);
    if (!project) throw new Error(`project ${projectId} not found`);
    await this.stop(projectId).catch(() => undefined); // kill live agents + clear inflight
    const repoDir = project.repoDir;
    await this.store.deleteProject(projectId);
    // Only remove a repo that lives under our workspace dir — never something an adopted
    // brownfield project pointed at (that's the user's own code). workspaceDir is absolute.
    const wsRoot = resolve(this.config.workspaceDir);
    if (repoDir && resolve(repoDir).startsWith(wsRoot)) {
      await rm(repoDir, { recursive: true, force: true }).catch((e) =>
        this.log.warn(`workspace cleanup for ${projectId} failed: ${(e as Error).message}`),
      );
    }
    this.log.log(`project ${projectId} deleted`);
  }

  /**
   * In-app AI assistant (#6): answer a human's question about ONE task, with that task's
   * context (spec, status, attempts, feedback). One-shot, read-only (permission "plan", no
   * tools) — it explains/translates/suggests, it does not act. Uses the Claude subscription.
   */
  async assistant(taskId: string, message: string): Promise<{ answer: string }> {
    const task = await this.store.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    const project = await this.store.getProject(task.projectId);
    const runs = await this.store.listRuns(taskId);
    const last = runs[runs.length - 1];
    const context = [
      `Task: ${task.title}`,
      `Role: ${task.role} · status: ${task.status} · complexity tier ${task.complexity} · ${runs.length} attempt(s)`,
      `Description: ${task.description}`,
      `Acceptance: ${task.acceptance}`,
      task.feedback ? `Latest note / how it was done: ${task.feedback}` : "",
      last ? `Last attempt: ${last.outcome ?? last.status}, $${(last.costMicroUsd / 1e6).toFixed(2)}` : "",
      project ? `Project: ${project.name} — ${project.spec.slice(0, 500)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const prompt = [
      "You are an assistant embedded in an agent orchestrator, helping a human understand ONE task.",
      "Answer the user's question concisely and concretely — you may explain, translate, or suggest a",
      "fix. Do not use tools; answer in plain text.",
      "",
      "## Task context",
      context,
      "",
      "## User question",
      message,
    ].join("\n");
    const res = await runAgent({
      cwd: project?.repoDir ?? repoRoot,
      prompt,
      model: this.config.defaultModel,
      maxTurns: 3,
      timeoutMs: 120_000,
      permissionMode: "plan",
      extraArgs: ["--allowed-tools", ""], // no tools → pure Q&A
    });
    return { answer: res.telemetry.resultText?.trim() || "(the assistant returned no answer)" };
  }

  /** Resume a stopped project: schedule whatever is ready again. */
  async resume(projectId: string): Promise<void> {
    const project = await this.store.getProject(projectId);
    if (!project) throw new Error(`project ${projectId} not found`);
    if (project.status === ProjectStatus.Done || project.status === ProjectStatus.Failed) return;
    await this.store.patchProject(projectId, { status: ProjectStatus.Running });
    await this.dispatchReady(projectId);
    this.log.log(`project ${projectId} resumed`);
  }

  /**
   * Revive a task a human wants another go at. Attempts start over and the task is
   * granted a fresh allowance (its old spend stays on the record — the cap becomes
   * `role cap + boost`), because a task that died on the money cap would otherwise die
   * again on the first check. Whatever its last attempt committed is still on its
   * branch, so the retry continues from there.
   *
   * Tasks that were only failed because this one failed ("Blocked: …") come back with it.
   */
  async retryTask(taskId: string, opts: { moreUsd?: number } = {}): Promise<{ revived: string[] }> {
    const task = await this.store.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    const project = await this.store.getProject(task.projectId);
    if (!project) throw new Error(`project ${task.projectId} not found`);

    const revived = await this.revive(task, opts.moreUsd);
    const cascade = revived.length ? await this.reviveBlockedDependents(task.projectId, revived) : [];
    const all = [...revived, ...cascade];

    if (project.status === ProjectStatus.Done || project.status === ProjectStatus.Failed) {
      await this.store.patchProject(project.id, { status: ProjectStatus.Running });
    }
    await this.dispatchReady(project.id);
    this.log.log(`revived ${all.length} task(s) in project ${project.id}`);
    return { revived: all };
  }

  /** Revive every failed task of a project — the one-click fix for a cascade. */
  async retryFailed(projectId: string, opts: { moreUsd?: number } = {}): Promise<{ revived: string[] }> {
    const tasks = await this.store.listTasks(projectId);
    const revived: string[] = [];
    for (const task of tasks.filter((t) => t.status === TaskStatus.Failed)) {
      revived.push(...(await this.revive(task, opts.moreUsd)));
    }
    if (revived.length) {
      revived.push(...(await this.reviveBlockedDependents(projectId, revived)));
      await this.store.patchProject(projectId, { status: ProjectStatus.Running });
      await this.dispatchReady(projectId);
    }
    this.log.log(`revived ${revived.length} failed task(s) in project ${projectId}`);
    return { revived };
  }

  /**
   * Restart the whole project: every task goes back to `planned` with a fresh attempt
   * count and allowance. The plan, the run history and the telemetry are kept — this is
   * "run it again", not "plan it again" (that is a new intake).
   */
  async restart(projectId: string, opts: { moreUsd?: number } = {}): Promise<{ revived: string[] }> {
    const tasks = await this.store.listTasks(projectId);
    const revived: string[] = [];
    for (const task of tasks) {
      if (task.status === TaskStatus.Running) continue; // leave a live run alone
      revived.push(...(await this.revive(task, opts.moreUsd, true)));
    }
    await this.store.patchProject(projectId, { status: ProjectStatus.Running });
    await this.dispatchReady(projectId);
    this.log.log(`restarted project ${projectId} (${revived.length} task(s))`);
    return { revived };
  }

  private async revive(task: TaskView, moreUsd?: number, includeDone = false): Promise<string[]> {
    if (!includeDone && task.status !== TaskStatus.Failed) return [];
    if (task.status === TaskStatus.Running) return [];
    // A task waiting on a human is not revivable by throwing money at it — only the
    // human can clear it (POST /api/tasks/:id/resolve). Even "restart everything"
    // leaves the lane alone, or the operator's instructions would silently vanish.
    if (task.status === TaskStatus.NeedsHuman) return [];

    const profile = roleProfile(task.role, {
      budgets: this.config.budgets,
      defaultModel: this.config.defaultModel,
    });
    const asked = toMicroUsd(moreUsd ?? profile.budgets.maxUsdPerTask);

    // A grant that does not lift the cap ABOVE what the task has already spent cannot buy
    // a single turn: the very next post-run check sees the same overspend and fails the
    // task again. That happened for real — a $4 grant to a task $5.15 over its cap bought
    // one more run, one more $3.75, and the identical failure. So the grant is topped up to
    // clear the existing spend plus the requested headroom.
    const tierCap = toMicroUsd(tierBudgets(asComplexity(task.complexity), profile.budgets).maxUsdPerTask);
    const capNow = tierCap + task.budgetBoostMicroUsd;
    const shortfall = Math.max(0, task.costMicroUsd - capNow);
    const grant = asked + shortfall;

    this.inflight.delete(task.id);
    await this.store.patchTask(task.id, {
      status: TaskStatus.Planned,
      attempts: 0,
      budgetBoostMicroUsd: task.budgetBoostMicroUsd + grant,
      feedback: task.feedback
        ? `[revived by an operator — another $${(grant / 1e6).toFixed(2)} granted` +
          (shortfall > 0
            ? `, of which $${(shortfall / 1e6).toFixed(2)} only covers what it had already overspent — its cap is now $${((capNow + grant) / 1e6).toFixed(2)}`
            : "") +
          `]\n\n${task.feedback}`
        : null,
    });
    return [task.id];
  }

  /**
   * Bring back the tasks that failed only because one of `roots` did — and only those.
   *
   * Two conditions, both necessary: the task must be **downstream of a revived root**
   * (a task blocked by some other failure is none of this revive's business), and
   * **nothing it depends on may still be failed** (otherwise it would be dispatched
   * into the same wall). Reviving is transitive, so a chain comes back one layer at a
   * time as its blockers clear.
   */
  private async reviveBlockedDependents(projectId: string, roots: string[]): Promise<string[]> {
    const revived: string[] = [];
    const cleared = new Set(roots);

    for (;;) {
      const tasks = await this.store.listTasks(projectId);
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const wave = tasks.filter(
        (t) =>
          t.status === TaskStatus.Failed &&
          (t.feedback ?? "").startsWith("Blocked:") &&
          t.deps.some((d) => cleared.has(d)) &&
          t.deps.every((d) => byId.get(d)?.status !== TaskStatus.Failed),
      );
      if (!wave.length) break;
      for (const t of wave) {
        this.inflight.delete(t.id);
        await this.store.patchTask(t.id, { status: TaskStatus.Planned, attempts: 0, feedback: null });
        cleared.add(t.id);
        revived.push(t.id);
      }
    }
    return revived;
  }

  /** A stopped project neither dispatches nor starts an attempt. */
  private async isStopped(projectId: string): Promise<boolean> {
    const project = await this.store.getProject(projectId);
    return project?.status === ProjectStatus.Paused;
  }

  // ── scheduling ────────────────────────────────────────────

  private toDag(tasks: TaskView[]): DagTask[] {
    return tasks.map((t) => ({ id: t.id, deps: t.deps, status: t.status, priority: t.priority }));
  }

  /** Commit count on a task's branch (0 if it has none) — the progress signal for escalation. */
  private async branchCommits(repoDir: string, taskId: string): Promise<number> {
    const r = await git(["rev-list", "--count", `task/${taskId}`], repoDir);
    if (r.code !== 0) return 0;
    const n = parseInt(r.stdout.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }

  /** Queue every task whose dependencies are satisfied and that isn't already running. */
  private async dispatchReady(projectId: string): Promise<void> {
    if (await this.isStopped(projectId)) return;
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

  /**
   * The role profile ONE attempt of this task runs under — the model router in practice.
   *
   * Two inputs beyond the role: the task's complexity tier, so a trivial task is not run
   * on the model a very complex one needs (#12), and the task's own run history, so a role
   * on an experimental model that keeps ending `retryable`/`fatal` (throttled, refusing,
   * crashing) drops to its fallback for the next attempt instead of burning the task (#13).
   */
  private async profileFor(task: TaskView): Promise<ReturnType<typeof roleProfile>> {
    // The project's own skills ride in the system prompt on top of the role's — resolved
    // here, per attempt, so an edit to a skill reaches the very next run.
    const projectSkills = projectSkillsFor(
      await this.store.listProjectSkills(task.projectId).catch(() => []),
      task.role,
    );
    const base = {
      budgets: this.config.budgets,
      defaultModel: this.config.defaultModel,
      projectSkills,
    };
    const primary = roleProfile(task.role, { ...base, complexity: task.complexity });
    if (!primary.fallbackModel) return primary;
    const runs = await this.store.listRuns(task.id).catch(() => []);
    const last = runs[runs.length - 1];
    const stalled = last?.model === primary.model && (last.outcome === "retryable" || last.outcome === "fatal");
    if (!stalled) return primary;
    this.log.warn(
      `task ${task.id}: ${primary.model} ended "${last?.outcome}" last attempt — falling back to ${primary.fallbackModel}`,
    );
    return roleProfile(task.role, { ...base, complexity: task.complexity, useFallback: true });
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

    if (project.status === ProjectStatus.Paused) {
      // Stopped between being queued and being picked up.
      this.inflight.delete(taskId);
      await this.store.patchTask(taskId, { status: TaskStatus.Planned });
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
    const profile = await this.profileFor(task);
    // The task's complexity tier sets its turn AND money budget; a revived/escalated task
    // carries the extra allowance granted on top of the tier's money cap.
    const boostUsd = task.budgetBoostMicroUsd / 1e6;
    const tiered = tierBudgets(asComplexity(task.complexity), profile.budgets, boostUsd);
    const budgets: Budgets =
      this.config.runner === "claude" ? tiered : { ...tiered, maxAttempts: SIM_MAX_ATTEMPTS };

    // The router's decision rides on the task itself, so the board can label the card
    // with the model working on it right now (and, once it ends, the one that ran it).
    await this.store.patchTask(taskId, { status: TaskStatus.Running, model: profile.model });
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
    let worktree: RecordingWorktree | null = null;
    let credentials: MaterializedCredentials | undefined;
    const abort = new AbortController();
    this.running.set(taskId, abort);
    try {
      const ports = await this.portsFor(project, task, profile, run.id, attempt, abort.signal);
      worktree = ports.worktree instanceof RecordingWorktree ? ports.worktree : null;
      credentials = ports.credentials;
      // Everything this run persists goes through the redactor: transcript, gate
      // output, feedback, memory. A granted token must not survive in the UI or the DB.
      this.redactors.set(run.id, makeRedactor(ports.credentials?.secrets ?? []));
      if (this.config.runner !== "claude") {
        await this.store.appendEvent(run.id, "assistant", { text: `Working on: ${task.title}` });
        // Simulated runs are instant; a small delay makes the board watchable.
        if (this.config.simDelayMs > 0) await sleep(this.config.simDelayMs + (attempt - 1) * 200);
      }
      const prompt = await this.buildPrompt(task, project, run.id);
      // Record the exact prompt sent for this attempt so the UI can show the per-task prompt
      // list (#1). Redacted (no granted secrets) and bounded so one attempt can't bloat the DB.
      const redact = this.redactors.get(run.id) ?? ((s: string) => s);
      await this.store.appendEvent(run.id, "prompt", { text: redact(prompt).slice(0, 20_000) });
      res = await executeTask({
        task: { id: taskId, role: task.role, priorAttempts: task.attempts },
        prompt,
        model: profile.model,
        budgets,
        taskSpentUsd: task.costMicroUsd / 1e6,
        projectSpentUsd: before.spentMicroUsd / 1e6,
        projectBudgetUsd: project.budgetMicroUsd / 1e6,
        ports,
      });
    } catch (e) {
      return this.handleAttemptError(task, run.id, attempt, budgets, before, e as Error);
    } finally {
      this.running.delete(taskId);
      await credentials?.cleanup();
    }

    const redact = this.redactors.get(run.id) ?? makeRedactor();
    res.feedback = redact(res.feedback);
    if (res.gate) res.gate = redactDeep(res.gate, redact);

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
      // The agent's own final summary of what it did — surfaced as "how the task was done" (#3).
      ...(t.resultText ? { result: redact(t.resultText).slice(0, 4_000) } : {}),
    });

    // Accumulate telemetry onto the task; project spend is incremented atomically.
    const totals = {
      tokensIn: task.tokensIn + tokensIn,
      tokensOut: task.tokensOut + t.usage.outputTokens,
      costMicroUsd: task.costMicroUsd + costMicro,
    };
    const spend = await this.store.addSpend(project.id, costMicro);

    // Learn from what actually happened (evidence, not the agent's self-report).
    await this.rememberAttempt(project, task, run.id, attempt, res, worktree);

    this.releaseRun(run.id);

    if (res.decision.action === "merge") {
      // On success, keep the agent's own summary of what it did as the task's "how it was
      // done" (#3) — shown on the task instead of the fix-this feedback used for failures.
      const summary = res.telemetry.resultText ? redact(res.telemetry.resultText).trim().slice(0, 1_500) : null;
      await this.finishTask(task, TaskStatus.Done, attempt, { feedback: summary, ...totals });
      return {};
    }

    // The agent hit a wall only a human can get past — an external credential, developer
    // access, an approval (#14). That is not a failure of its work: the task is parked in
    // the "needs you" lane with the instructions, its attempts are given back (it must not
    // burn retries on something it cannot do), and its branch is kept for the resume.
    if (res.humanRequest) {
      await this.parkForHuman(task, res.humanRequest, {
        note: res.feedback,
        runId: run.id,
        totals,
      });
      return {};
    }
    if (res.decision.action === "retry" && !spend.exhausted) {
      if (await this.isStopped(project.id)) {
        // Killed by an operator: park the task, keep the telemetry and the branch.
        // Do NOT consume the attempt. `maxAttempts` is a judgement on the work — "this task
        // has now failed N times on its own merits" — and an operator stopping the project
        // says nothing about the work. Charging it cost a task on attempt 5 of 6 one of its
        // last two chances for the crime of being in flight when someone hit stop, on a run
        // that recorded 0 turns. The run row keeps the cost and the branch is kept, so the
        // next attempt resumes on top of whatever was committed.
        this.inflight.delete(taskId);
        await this.store.patchTask(taskId, {
          status: TaskStatus.Planned,
          attempts: Math.max(0, attempt - 1),
          feedback: `[stopped] the project was stopped mid-run.\n\n${res.feedback}`,
          ...totals,
        });
        return {};
      }
      // A run that burned every turn it was given and still did not finish is evidence the
      // task does not fit its tier — and unlike the escalation below, that evidence is
      // available NOW, on the retry, not at the end. Waiting cost two tasks five attempts
      // each: both were cut off at the ceiling twice, then ground through three near-miss
      // gates and failed on the attempt count. Deliberately not conditioned on new commits:
      // a task that cannot even finish its first pass may legitimately have none yet, which
      // is exactly the case the commit-based rule below cannot see.
      // `terminal_reason` is the CLI saying so itself; the turn count is the fallback for a
      // stream that was truncated before it could.
      const hitTurnCeiling =
        res.telemetry.outcome === "incomplete" &&
        (res.telemetry.terminalReason === "max_turns" || res.telemetry.numTurns >= budgets.maxTurns);
      // Read the tier fresh: an operator may have raised it while this attempt was running,
      // and a bump computed from the dispatch-time snapshot would quietly undo that.
      const currentTier = asComplexity((await this.store.getTask(taskId))?.complexity ?? task.complexity);
      const bumped = hitTurnCeiling && currentTier < 6 ? nextTier(currentTier) : null;
      if (bumped) {
        this.log.log(
          `task ${taskId}: cut off at the turn ceiling (${res.telemetry.numTurns}/${budgets.maxTurns}) — raising to complexity ${bumped}`,
        );
      }

      await this.store.patchTask(taskId, {
        status: TaskStatus.Queued,
        attempts: attempt,
        ...(bumped ? { complexity: bumped } : {}),
        feedback: bumped
          ? `[escalated] ran out of turns (${res.telemetry.numTurns}/${budgets.maxTurns}) without finishing — raised to complexity ${bumped} for more room.\n\n${res.feedback}`
          : res.feedback,
        ...totals,
      });
      const delay = this.config.runner === "claude"
        ? res.decision.delayMs
        : Math.min(res.decision.delayMs, SIM_RETRY_CAP_MS);
      return { requeueDelayMs: delay };
    }

    // Auto-escalation: a task that ran out of turns/money but is genuinely PROGRESSING
    // (new commits on its branch since the last attempt) is bumped to the next complexity
    // tier — more turns AND budget — and retried, instead of failing. A task that was just
    // looping (no new commits) is NOT rewarded; it falls through to the normal failure. This
    // is the "analyse before you pay" rule: only real progress earns more resources.
    if (
      this.config.runner === "claude" &&
      project.repoDir &&
      res.decision.action === "fail" &&
      (res.telemetry.outcome === "incomplete" || res.decision.budgetStop === true) &&
      asComplexity(task.complexity) < 6 &&
      !spend.exhausted &&
      !(await this.isStopped(project.id))
    ) {
      const commits = await this.branchCommits(project.repoDir, task.id);
      if (commits > task.progressCommits) {
        // Compute from the CURRENT tier, not the one this attempt started with. An attempt
        // runs for tens of minutes, and an operator raising the tier meanwhile (the very
        // mitigation this system recommends for a mis-tiered task) would otherwise be
        // silently reverted: `task` is the snapshot taken at dispatch. Observed for real —
        // a manual raise to T4 was overwritten by a bump computed from the stale T2.
        const current = asComplexity((await this.store.getTask(taskId))?.complexity ?? task.complexity);
        const bumped: Complexity = nextTier(current);
        this.inflight.delete(taskId);
        await this.store.patchTask(taskId, {
          status: TaskStatus.Queued,
          attempts: 0,
          complexity: bumped,
          progressCommits: commits,
          feedback:
            `[escalated] real progress (${task.progressCommits}→${commits} commits) but ran out of room — ` +
            `raised to complexity ${bumped} (more turns + budget) and resuming.\n\n${res.feedback}`,
          ...totals,
        });
        this.log.log(
          `escalated task ${task.id} to complexity ${bumped} (progress ${task.progressCommits}→${commits} commits)`,
        );
        return { requeueDelayMs: 1000 };
      }
    }

    let feedback = spend.exhausted
      ? `${res.feedback}\n\n[stopped] project budget exhausted ($${(spend.spentMicroUsd / 1e6).toFixed(4)} ≥ $${(spend.budgetMicroUsd / 1e6).toFixed(2)}).`
      : res.feedback;

    // Stopped by a cap rather than judged wrong: the branch was kept, so say exactly
    // what landed on it, where the run stopped, and how to pick it back up.
    if (res.preserved) {
      const handover = await this.handoverReport(project, task, res, attempt, totals.costMicroUsd);
      feedback = `${feedback}\n\n${handover}`;
      await this.store.appendEvent(run.id, "stopped", {
        reason: res.decision.reason,
        branch: res.branch,
        attempt,
        spentUsd: totals.costMicroUsd / 1e6,
      });
    }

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
    const redact = this.redactors.get(runId) ?? makeRedactor();
    this.releaseRun(runId);
    await this.store.patchRun(runId, {
      status: RunStatus.Failed,
      outcome: "retryable",
      endedAt: new Date().toISOString(),
    });
    await this.store.appendEvent(runId, "error", { message: redact(err.message) });

    const decision = decide({
      outcome: "retryable",
      gatePassed: null,
      attempts: attempt,
      budgets,
      taskSpentUsd: task.costMicroUsd / 1e6,
      projectSpentUsd: before.spentMicroUsd / 1e6,
      projectBudgetUsd: before.budgetMicroUsd / 1e6,
    });
    const feedback = redact(`[${decision.action}] ${decision.reason}\n\ninfrastructure error: ${err.message}`);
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
  /** Forget a finished run's scrubber (the values are gone with the process anyway). */
  private releaseRun(runId: string): void {
    this.redactors.delete(runId);
  }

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

  // ── the human-required lane (#14) ─────────────────────────

  /**
   * Park a task for the operator. Deliberately NOT a failure: attempts are reset (the
   * wall is not the agent's fault and must not eat its retries), the branch its last
   * attempt left is kept, and the instructions travel with the task so the human knows
   * exactly what to do and what to paste back. Dependents simply stay unready.
   */
  private async parkForHuman(
    task: TaskView,
    request: HumanRequest,
    opts: { note?: string; runId?: string; totals?: Partial<TaskView> } = {},
  ): Promise<void> {
    this.inflight.delete(task.id);
    if (opts.runId) {
      await this.store
        .appendEvent(opts.runId, "needs_human", {
          what: request.what,
          url: request.url ?? null,
          credential: request.credentialName ?? null,
          raisedBy: request.raisedBy,
        })
        .catch(() => undefined);
    }
    await this.store.patchTask(task.id, {
      status: TaskStatus.NeedsHuman,
      attempts: 0,
      humanRequest: request,
      feedback: renderHumanRequest(request, opts.note),
      ...(opts.totals ?? {}),
    });
    this.log.log(`task ${task.id} parked for a human: ${request.what}`);
    await this.afterTerminal(task.projectId);
  }

  /**
   * The human did the thing. Whatever they pasted back is stored as a credential (so the
   * next run gets it through the normal grant path, sealed and redacted like any other),
   * the task goes back to `planned` with a clean slate, and the project starts moving again.
   */
  async resolveHuman(
    taskId: string,
    input: {
      note?: string;
      /** One credential — kept for callers that only ever hand back a single value. */
      credential?: OperatorCredential;
      /**
       * Several at once. A real external step rarely produces exactly one secret: an
       * exchange key pair is two values, and one with a passphrase is three. Storing them
       * one at a time would leave the task half-unblocked between calls.
       */
      credentials?: OperatorCredential[];
    } = {},
  ): Promise<{ task: TaskView; storedCredential: string | null; storedCredentials: string[] }> {
    const task = await this.store.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    if (task.status !== TaskStatus.NeedsHuman) {
      throw new Error(`task ${taskId} is not waiting on a human (status ${task.status})`);
    }

    const submitted = [...(input.credentials ?? []), ...(input.credential ? [input.credential] : [])].filter(
      (c) => c.name?.trim() && c.value?.trim(),
    );
    const storedCredentials: string[] = [];
    const credentialErrors: string[] = [];
    for (const c of submitted) {
      const name = c.name.trim();
      try {
        await this.credentials.put({
          projectId: task.projectId,
          name,
          value: c.value.trim(),
          kind: c.kind ?? "env",
          roles: c.roles ?? [],
          description: `provided by the operator for task "${task.title}"`,
        });
        storedCredentials.push(name);
      } catch (e) {
        // The credential store needs Postgres + a master key. Not having it must not
        // trap the task in the lane — the human is told, and can set the value another way.
        // One value failing must not discard the others, so this does not throw.
        const message = (e as Error).message;
        credentialErrors.push(`${name}: ${message}`);
        this.log.warn(`could not store the operator's credential ${name} for ${taskId}: ${message}`);
      }
    }
    const storedCredential = storedCredentials[0] ?? null;

    const parts = [
      `[unblocked by the operator] ${task.humanRequest?.what ?? "human step completed"}`,
      storedCredentials.length
        ? `Credential${storedCredentials.length > 1 ? "s" : ""} ${storedCredentials
            .map((n) => `\`${n}\``)
            .join(", ")} ${storedCredentials.length > 1 ? "are" : "is"} now available to this project's agents.`
        : "",
      credentialErrors.length ? `NOTE: these values were NOT stored — ${credentialErrors.join("; ")}` : "",
      input.note ?? "",
    ].filter(Boolean);

    const updated = await this.store.patchTask(taskId, {
      status: TaskStatus.Planned,
      attempts: 0,
      humanRequest: null,
      feedback: parts.join("\n\n"),
    });

    const project = await this.store.getProject(task.projectId);
    if (project && project.status !== ProjectStatus.Paused) {
      await this.store.patchProject(task.projectId, { status: ProjectStatus.Running });
    }
    await this.dispatchReady(task.projectId);
    this.log.log(
      `task ${taskId} unblocked by a human${storedCredentials.length ? ` (+${storedCredentials.join(", ")})` : ""}`,
    );
    return { task: updated, storedCredential, storedCredentials };
  }

  /**
   * A human-readable handover for work that was stopped rather than rejected: what the
   * agent actually landed (commits + files, read from the preserved branch), how far it
   * got, and how to continue — by hand or by raising the cap and resuming.
   */
  private async handoverReport(
    project: ProjectView,
    task: TaskView,
    res: Awaited<ReturnType<typeof executeTask>>,
    attempt: number,
    spentMicroUsd: number,
  ): Promise<string> {
    const lines: string[] = ["## Stopped — the work is kept, not thrown away", ""];
    lines.push(`Reason: ${res.decision.reason}`);
    lines.push(
      `Progress: attempt ${attempt}, run ended \`${res.telemetry.outcome}\`` +
        `${res.telemetry.terminalReason ? ` (${res.telemetry.terminalReason})` : ""}, ` +
        `${res.telemetry.numTurns} turns, $${(spentMicroUsd / 1e6).toFixed(4)} spent on this task.`,
    );

    if (project.repoDir && res.branch) {
      const base = project.baseBranch ?? "main";
      const summary = await branchSummary(project.repoDir, base, res.branch).catch(() => null);
      if (summary?.commits.length) {
        lines.push("", `### What landed on \`${res.branch}\` (${summary.commits.length} commit(s))`, "");
        for (const c of summary.commits.slice(0, 20)) lines.push(`- ${c.sha} ${c.subject}`);
        if (summary.files.length) {
          lines.push("", `Files touched: ${summary.files.slice(0, 30).join(", ")}`);
        }
      } else {
        lines.push("", `The branch \`${res.branch}\` was kept but has no commits — the agent never committed.`);
      }
    }

    if (res.gate) {
      lines.push(
        "",
        "### Gate at the point it stopped",
        "",
        res.gate.stages.map((st) => `- ${st.name}: ${st.passed ? "green" : "RED"}`).join("\n"),
      );
      const red = res.gate.stages.find((st) => !st.passed);
      if (red?.output) lines.push("", "```", red.output.slice(0, 800), "```");
    } else {
      lines.push("", "The gate never ran — the run did not finish cleanly.");
    }

    if (res.telemetry.resultText) {
      lines.push("", "### The agent's last word", "", res.telemetry.resultText.slice(0, 800));
    }

    lines.push(
      "",
      "### Still to do",
      "",
      task.acceptance || "(no acceptance criteria were given for this task)",
      "",
      "### How to continue",
      "",
      project.repoDir && res.branch
        ? `Inspect it: \`git -C ${JSON.stringify(project.repoDir)} log ${project.baseBranch ?? "main"}..${res.branch}\`. ` +
          "Raise the cap (MAX_USD_PER_TASK / the role's `power` in agents/manifest.json, or the project budget) " +
          "and press Resume — the next attempt continues on this branch instead of redoing the work."
        : "Raise the cap and press Resume; the next attempt continues where this one stopped.",
    );
    return lines.join("\n");
  }

  /** Fail whatever a failed dependency blocked, dispatch what became ready, settle. */
  private async afterTerminal(projectId: string): Promise<void> {
    let tasks = await this.store.listTasks(projectId);
    for (;;) {
      const blocked = blockedTasks(this.toDag(tasks)).filter(
        (t) => t.status === TaskStatus.Planned || t.status === TaskStatus.Queued,
      );
      if (!blocked.length) break;
      const byId = new Map(tasks.map((t) => [t.id, t]));
      for (const b of blocked) {
        this.inflight.delete(b.id);
        // Name the prerequisite. One real failure can black out most of a plan — 35 cards
        // reading "a prerequisite task failed" tell an operator nothing about which one to
        // fix, and the answer is right here.
        const culprits = b.deps
          .map((d) => byId.get(d))
          .filter((d) => d?.status === TaskStatus.Failed)
          .map((d) => `"${d!.title}"`);
        await this.store.patchTask(b.id, {
          status: TaskStatus.Failed,
          feedback: culprits.length
            ? `Blocked: waiting on ${culprits.join(" and ")}, which failed. Fix that task and retry it — this one comes back with it.`
            : "Blocked: a prerequisite task failed.",
        });
      }
      tasks = await this.store.listTasks(projectId);
    }

    await this.dispatchReady(projectId);

    tasks = await this.store.listTasks(projectId);
    const settled = tasks.every((t) => t.status === TaskStatus.Done || t.status === TaskStatus.Failed);
    if (tasks.length === 0 || (await this.isStopped(projectId))) return;

    if (!settled) {
      // Not settled, but is anything actually going to move? When every remaining task is
      // waiting on a human (or on one that is), the project says so instead of showing a
      // spinner forever — it is not running, and it has not failed.
      const moving = tasks.some((t) => t.status === TaskStatus.Running || t.status === TaskStatus.Queued);
      const ready = readyTasks(this.toDag(tasks)).length > 0;
      const waiting = tasks.some((t) => t.status === TaskStatus.NeedsHuman);
      const already = (await this.store.getProject(projectId))?.status === ProjectStatus.NeedsHuman;
      if (!moving && !ready && waiting && !already) {
        await this.store.patchProject(projectId, { status: ProjectStatus.NeedsHuman });
        const n = tasks.filter((t) => t.status === TaskStatus.NeedsHuman).length;
        this.log.log(`project ${projectId} is waiting on you: ${n} task(s) need a human`);
      }
      return;
    }
    const done = tasks.filter((t) => t.status === TaskStatus.Done).length;
    const project = await this.store.patchProject(projectId, {
      status: done === 0 ? ProjectStatus.Failed : ProjectStatus.Done,
    });
    this.log.log(`project ${projectId} settled: ${done}/${tasks.length} tasks done`);

    // A finished change is archived in the repo with its outcome — the proposal and
    // what actually landed stay together in the history.
    if (project.repoDir && project.changeSlug) {
      const outcome = `${done}/${tasks.length} tasks merged. ${tasks
        .filter((t) => t.status === TaskStatus.Failed)
        .map((t) => `FAILED: ${t.title}`)
        .join("; ") || "No failures."}`;
      await withRepoLock(project.repoDir, () => archiveChange(project.repoDir!, project.changeSlug!, outcome)).catch(
        (e) => this.log.warn(`archiving change failed: ${(e as Error).message}`),
      );
    }
  }

  // ── ports (sim vs real) ───────────────────────────────────

  private async portsFor(
    project: ProjectView,
    task: TaskView,
    /** Resolved ONCE per attempt by the caller: re-resolving here would look at this
     *  attempt's own (still running) row and could disagree about the model. */
    profile: RoleProfile,
    runId: string,
    attempt: number,
    signal?: AbortSignal,
  ): Promise<{
    agent: AgentPort;
    gate: GatePort;
    worktree: WorktreePort;
    credentials?: MaterializedCredentials;
  }> {
    if (this.config.runner === "claude") {
      const target = await this.ensureRepo(project);
      const constitution = await readConstitution(target.repoDir);

      // Credentials are resolved per run and per role, and are the only reason this
      // agent process differs from a bare one. Their values are also what the run's
      // redactor scrubs from everything the run persists.
      const grants = await this.credentials.grantsFor(project.id, task.role, runId);
      const credentials = await materializeGrants(grants, { allowPush: project.allowPush });
      if (credentials.names.length) {
        await this.store.appendEvent(runId, "credentials", {
          granted: credentials.names,
          push: project.allowPush ? "allowed" : "blocked",
        });
      }

      return {
        credentials,
        agent: new ClaudeAgent({
          env: credentials.env,
          signal,
          model: profile.model,
          // The constitution binds every role: it rides in the system prompt, not in
          // the task text an agent might skim past.
          systemPrompt: constitution
            ? `${profile.systemPrompt}\n\n---\n\n## Project constitution (binding)\n\n${constitution}`
            : profile.systemPrompt,
          tools: profile.tools,
          onEvent: (e) => void this.recordStreamEvent(runId, e),
        }),
        // The gate narrows itself to this task's diff and keeps a per-task incremental
        // cache between attempts (#12) — same contract, less wall-clock.
        gate: new RealGate(target.base, undefined, {
          repoDir: target.repoDir,
          taskId: task.id,
          scope: this.config.gateScope,
        }),
        worktree: new RecordingWorktree(new RealWorktree(target.repoDir, target.base), target.repoDir),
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
      const redact = this.redactors.get(runId) ?? makeRedactor();
      await this.store.appendEvent(runId, String(e.type ?? "event"), redactDeep(compactEvent(e), redact));
    } catch (err) {
      this.log.warn(`dropping transcript event: ${(err as Error).message}`);
    }
  }

  /**
   * Write what this attempt proved into memory, and record in the transcript that we
   * did. Memory must never be able to fail a task, so everything here is best-effort.
   */
  private async rememberAttempt(
    project: ProjectView,
    task: TaskView,
    runId: string,
    attempt: number,
    res: Awaited<ReturnType<typeof executeTask>>,
    worktree: RecordingWorktree | null,
  ): Promise<void> {
    if (this.memory.kind === "off") return;
    try {
      const { facts, episode } = attemptMemory({
        task: { id: task.id, title: task.title, role: task.role },
        attempt,
        merged: res.merged,
        outcome: res.telemetry.outcome,
        decision: { action: res.decision.action, reason: res.decision.reason },
        gate: res.gate,
        changedFiles: worktree?.changedFiles ?? [],
        repoScripts: project.repoDir && res.merged ? await repoScripts(project.repoDir) : [],
        costUsd: res.telemetry.costUsd,
        numTurns: res.telemetry.numTurns,
        feedback: res.feedback,
      });
      const redact = this.redactors.get(runId) ?? makeRedactor();
      await this.memory.remember({
        projectId: project.id,
        taskId: task.id,
        runId,
        facts: redactDeep(facts, redact),
        episode: redactDeep(episode, redact),
      });
      await this.store.appendEvent(runId, "memory", {
        wrote: facts.length,
        episode: episode.title,
        kind: this.memory.kind,
      });
    } catch (e) {
      this.log.warn(`memory write failed: ${(e as Error).message}`);
    }
  }

  private async buildPrompt(task: TaskView, project: ProjectView, runId?: string): Promise<string> {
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
            project.planMode === "delta"
              ? "This is a CHANGE to an existing codebase: the current code is the baseline. " +
                `Read ${project.changeSlug ? changePath(project.changeSlug) : "spec/changes/*/proposal.md"} for the agreed scope, ` +
                "follow the conventions already in the repo, and change nothing the proposal did not ask for."
              : "",
            "",
            // Every role can hand a task back to the operator rather than loop on a wall
            // it cannot pass (#14).
            escalationContract(),
          ]
            .filter(Boolean)
            .join("\n")
        : "";

    // Memory is recalled per attempt, not per task: after a failure the query includes
    // the feedback, so the next attempt gets the episodes about that failure.
    const recalled = await this.recallFor(task, project, runId);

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
      recalled,
      fb,
    ]
      .filter((part) => part !== "")
      .join("\n");
  }

  /** Hybrid recall for this task, rendered as a bounded prompt block. */
  private async recallFor(task: TaskView, project: ProjectView, runId?: string): Promise<string> {
    if (this.memory.kind === "off") return "";
    try {
      const query = [task.title, task.description, task.acceptance, task.feedback ?? ""].join(" ");
      const recall = await this.memory.recall(project.id, query);
      const block = renderMemory(recall);
      if (block && runId) {
        await this.store.appendEvent(runId, "memory", {
          recalled: recall.facts.length,
          episodes: recall.episodes.length,
          via: [...new Set([...recall.facts.map((f) => f.via), ...recall.episodes.map((e) => e.via)])],
        });
      }
      return block ? `\n${block}` : "";
    } catch (e) {
      this.log.warn(`memory recall failed: ${(e as Error).message}`);
      return "";
    }
  }
}

/**
 * Wraps the real worktree port to capture WHICH files a task changed, at the only
 * moment they can be known cheaply: just before the branch is merged. Those paths are
 * evidence — they become memory facts ("src/x.js was implemented by task Y").
 */
export class RecordingWorktree implements WorktreePort {
  changedFiles: string[] = [];
  constructor(
    private readonly inner: WorktreePort,
    private readonly repoDir: string,
  ) {}
  create(taskId: string): Promise<Worktree> {
    return this.inner.create(taskId);
  }
  async merge(wt: Worktree): Promise<void> {
    const diff = await git(["diff", "--name-only", `${wt.base}...${wt.branch}`], this.repoDir).catch(() => null);
    this.changedFiles = (diff?.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).slice(0, 50);
    await this.inner.merge(wt);
  }
  destroy(wt: Worktree): Promise<void> {
    return this.inner.destroy(wt);
  }
  /**
   * Forwarded, and it matters more than it looks. The supervisor keeps a branch with
   * `if (preserve && ports.worktree.discard)` — an undefined method silently means
   * `destroy`, which deletes the branch. This decorator used to implement only three of
   * the four, so every "the work is kept, not thrown away" handover was a lie: the report
   * pointed at a branch the same call had just deleted. Anything added to WorktreePort
   * has to be forwarded here.
   */
  discard(wt: Worktree): Promise<void> {
    return this.inner.discard ? this.inner.discard(wt) : this.inner.destroy(wt);
  }
  hold(wt: Worktree): () => void {
    return this.inner.hold?.(wt) ?? (() => undefined);
  }
}

/**
 * The parked task's feedback, written for the person who has to act on it: what to do,
 * where, what to paste back, and what the agent already managed before it stopped.
 */
export function renderHumanRequest(request: HumanRequest, agentNote?: string): string {
  const lines = ["## Waiting on you", "", request.what];
  if (request.url) lines.push("", `Where: ${request.url}`);
  if (request.instructions) lines.push("", "### Steps", "", request.instructions);
  if (request.credentialName) {
    lines.push(
      "",
      "### What to paste back",
      "",
      `\`${request.credentialName}\` — paste it into this task's resolve box. It is stored ` +
        "sealed as a project credential, handed to the agents that need it, and scrubbed " +
        "from every transcript.",
    );
  }
  if (agentNote?.trim()) {
    lines.push("", "### Where the agent stopped", "", agentNote.trim().slice(0, 2_000));
  }
  return lines.join("\n");
}

/** npm scripts the target repo defines — the gate stages every later task will face. */
async function repoScripts(repoDir: string): Promise<string[]> {
  try {
    const pkg = JSON.parse(await readFile(join(repoDir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    return Object.keys(pkg.scripts ?? {});
  } catch {
    return [];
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

/**
 * Compact one stream-json event into a transcript entry that a human can actually read.
 *
 * The raw stream is mostly bookkeeping: an `assistant` message whose content is a tool
 * call, then a `user` message carrying that tool's result. Storing only the type gives
 * a wall of "assistant / user {}" that says nothing about what the agent did. So each
 * event keeps *what happened*: the text, which tool with which argument (the command,
 * the file, the pattern), and how the tool answered — all bounded, because this is
 * persisted for every run.
 */
export function compactEvent(e: StreamEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (e.subtype) out.subtype = e.subtype;

  // The init event describes the agent itself.
  if (e.type === "system" && e.subtype === "init") {
    if (typeof e.model === "string") out.model = e.model;
    if (typeof e.cwd === "string") out.cwd = e.cwd;
    if (Array.isArray(e.tools)) out.toolCount = e.tools.length;
    if (typeof e.permissionMode === "string") out.permissionMode = e.permissionMode;
  }

  const message = e.message as { content?: unknown; model?: string } | undefined;
  if (message?.model) out.model = message.model;

  const content = message?.content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const results: Array<Record<string, unknown>> = [];
    let thinking = 0;

    for (const block of content as Array<Record<string, unknown>>) {
      switch (block?.type) {
        case "text":
          if (typeof block.text === "string" && block.text.trim()) texts.push(block.text);
          break;
        case "thinking":
          thinking++;
          break;
        case "tool_use":
          calls.push({
            name: String(block.name ?? "tool"),
            detail: toolDetail(String(block.name ?? ""), block.input as Record<string, unknown> | undefined),
          });
          break;
        case "tool_result": {
          const preview = resultPreview(block.content);
          results.push({
            ok: block.is_error !== true,
            ...(preview ? { preview } : {}),
          });
          break;
        }
      }
    }
    if (texts.length) out.text = texts.join("\n").slice(0, MAX_TEXT);
    if (thinking) out.thinking = thinking;
    if (calls.length) out.calls = calls;
    if (results.length) out.results = results;
  } else if (typeof e.result === "string") {
    out.text = e.result.slice(0, MAX_TEXT);
  }

  if (typeof e.total_cost_usd === "number") out.total_cost_usd = e.total_cost_usd;
  if (typeof e.num_turns === "number") out.num_turns = e.num_turns;
  if (e.usage) out.usage = e.usage;
  // A throttling notice is worth seeing: it explains a slow or retried run.
  const rateLimit = e.rate_limit_info as { status?: string } | undefined;
  if (rateLimit?.status) out.rateLimit = rateLimit.status;
  return out;
}

const MAX_TEXT = 2000;
const MAX_DETAIL = 300;
const MAX_PREVIEW = 400;

/** The one argument that says what a tool call is doing. */
function toolDetail(name: string, input?: Record<string, unknown>): string {
  if (!input) return "";
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const clip = (v: string): string => (v.length > MAX_DETAIL ? `${v.slice(0, MAX_DETAIL)}…` : v);

  switch (name) {
    case "Bash":
      return clip(str(input.command) || str(input.description));
    case "Read":
      return clip(str(input.file_path) + (input.limit ? ` (${input.offset ?? 0}..+${input.limit})` : ""));
    case "Write": {
      const lines = str(input.content).split("\n").length;
      return clip(`${str(input.file_path)} (${lines} line${lines === 1 ? "" : "s"})`);
    }
    case "Edit":
      return clip(`${str(input.file_path)}${input.replace_all ? " (all occurrences)" : ""}`);
    case "Glob":
    case "Grep":
      return clip(`${str(input.pattern)}${input.path ? ` in ${str(input.path)}` : ""}`);
    case "WebFetch":
      return clip(str(input.url));
    case "WebSearch":
      return clip(str(input.query));
    case "TodoWrite":
      return Array.isArray(input.todos) ? `${input.todos.length} item(s)` : "";
    case "Task":
      return clip(str(input.description) || str(input.subagent_type));
    default: {
      // Unknown tool: show the first short scalar argument rather than nothing.
      const first = Object.entries(input).find(([, v]) => typeof v === "string" && v.length < 200);
      return first ? clip(`${first[0]}=${first[1] as string}`) : "";
    }
  }
}

/** First useful lines of a tool result, so a failure is visible without digging. */
function resultPreview(content: unknown): string {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? (content as Array<Record<string, unknown>>)
            .map((b) => (typeof b.text === "string" ? b.text : ""))
            .filter(Boolean)
            .join("\n")
        : "";
  const trimmed = text.trim();
  if (!trimmed) return "";
  return trimmed.length > MAX_PREVIEW ? `${trimmed.slice(0, MAX_PREVIEW)}…` : trimmed;
}

/**
 * Which simulated behavior a demo task carries. Derived from the plan by title so it
 * survives a restart (the demo's scripted 429 / gate failure / security block stay put
 * even when the state comes back from Postgres).
 */
/** Behaviours a task can ask for by name, so the simulation can model a path the demo plan
 *  happens not to contain (a turn-ceiling cut-off, for one). Only meaningful under
 *  RUNNER=sim, where the whole agent is a fake anyway. */
const SIM_BEHAVIOURS: Behavior[] = ["normal", "provider-flaky", "gate-flaky", "hard-fail", "turn-capped"];

function simProfile(task: TaskView): { behavior: Behavior; key: string } {
  const match = buildDemoPlan().find((p) => p.title === task.title);
  if (match) return { behavior: match.behavior, key: match.key };
  const named = SIM_BEHAVIOURS.find((b) => b === task.title);
  return { behavior: named ?? "normal", key: task.title || task.id };
}
