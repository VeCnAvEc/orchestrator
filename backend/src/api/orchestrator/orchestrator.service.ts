import { Injectable, Logger } from "@nestjs/common";
import { AgentRole, ProjectStatus, RunStatus, TaskStatus } from "../../entities/enums";
import { toMicroUsd } from "../../driver/stream-parser";
import { executeTask } from "../../engine/supervisor";
import { readyTasks } from "../../engine/dag";
import { Budgets, DagTask } from "../../engine/types";
import { StoreService } from "../store/store.service";
import { TaskView } from "../store/types";
import { Behavior, SimAgent, SimGate, buildDemoPlan, simWorktree } from "./sim";

/** Model router: which model each role runs on (mirrors agents/manifest.json). */
const MODEL_BY_ROLE: Record<AgentRole, string> = {
  [AgentRole.Planner]: "opus",
  [AgentRole.Backend]: "sonnet",
  [AgentRole.Frontend]: "sonnet",
  [AgentRole.Qa]: "sonnet",
  [AgentRole.Security]: "opus",
  [AgentRole.Validator]: "haiku",
};

const SIM_BUDGETS: Budgets = { maxAttempts: 3, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 };
const CONCURRENCY = 2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class OrchestratorService {
  private readonly log = new Logger(OrchestratorService.name);
  private readonly behavior = new Map<string, Behavior>(); // taskId -> behavior
  private readonly key = new Map<string, string>(); // taskId -> plan key

  constructor(private readonly store: StoreService) {}

  /** Intake a spec: create the project, plan it into tasks, and start the run loop. */
  intake(name: string, spec: string, budgetUsd = 25): { projectId: string } {
    const project = this.store.createProject(name, spec, toMicroUsd(budgetUsd));

    // Plan → tasks. (Demo planner; real mode calls the planner agent + parsePlan.)
    const plan = buildDemoPlan();
    const idByKey = new Map<string, string>();
    for (const pt of plan) {
      const task = this.store.createTask(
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
      this.behavior.set(task.id, pt.behavior);
      this.key.set(task.id, pt.key);
    }
    // Resolve dep keys → task ids now that all ids exist.
    for (const pt of plan) {
      const id = idByKey.get(pt.key)!;
      this.store.patchTask(id, { deps: pt.deps.map((k) => idByKey.get(k)!) });
    }

    this.store.patchProject(project.id, { status: ProjectStatus.Running });
    // Fire-and-forget the loop; the HTTP response returns immediately.
    void this.runLoop(project.id).catch((e) => this.log.error(`run loop failed: ${e}`));
    return { projectId: project.id };
  }

  private toDag(tasks: TaskView[]): DagTask[] {
    return tasks.map((t) => ({ id: t.id, deps: t.deps, status: t.status }));
  }

  /** Supervisor loop: run ready tasks (bounded concurrency) until the DAG settles. */
  private async runLoop(projectId: string): Promise<void> {
    for (;;) {
      const tasks = this.store.listTasks(projectId);
      const ready = readyTasks(this.toDag(tasks)).map((d) => this.store.getTask(d.id)!);
      if (ready.length === 0) {
        const pending = tasks.some((t) => t.status !== TaskStatus.Done && t.status !== TaskStatus.Failed);
        if (!pending) break; // settled
        // Remaining tasks are blocked by a failed dependency — mark and finish.
        for (const t of tasks) {
          if (t.status === TaskStatus.Planned || t.status === TaskStatus.Queued) {
            this.store.patchTask(t.id, { status: TaskStatus.Failed, feedback: "Blocked: a prerequisite task failed." });
          }
        }
        break;
      }
      const batch = ready.slice(0, CONCURRENCY);
      await Promise.all(batch.map((t) => this.runTaskToCompletion(t.id)));
    }
    this.store.patchProject(projectId, { status: ProjectStatus.Done });
    this.log.log(`project ${projectId} settled`);
  }

  /** Run a single task through retries until it merges or fails. */
  private async runTaskToCompletion(taskId: string): Promise<void> {
    const behavior = this.behavior.get(taskId) ?? "normal";
    const key = this.key.get(taskId) ?? taskId;

    for (;;) {
      const task = this.store.getTask(taskId)!;
      const project = this.store.getProject(task.projectId)!;
      const attempt = task.attempts + 1;
      const model = MODEL_BY_ROLE[task.role];

      this.store.patchTask(taskId, { status: TaskStatus.Running });
      const run = this.store.startRun({
        taskId,
        attempt,
        role: task.role,
        model,
        outcome: null,
        numTurns: 0,
        durationMs: 0,
        tokensIn: 0,
        tokensOut: 0,
        costMicroUsd: 0,
        gateResult: null,
      });
      this.store.appendEvent(run.id, "system", { subtype: "init", model, cwd: `workspace/${project.id}`, attempt });
      this.store.appendEvent(run.id, "assistant", { text: `Working on: ${task.title}` });
      await sleep(600 + (attempt - 1) * 200); // visible "in progress"

      const res = await executeTask({
        task: { id: taskId, role: task.role, priorAttempts: task.attempts },
        prompt: this.buildPrompt(task),
        model,
        budgets: SIM_BUDGETS,
        taskSpentUsd: task.costMicroUsd / 1_000_000,
        projectSpentUsd: project.costMicroUsd / 1_000_000,
        projectBudgetUsd: project.budgetMicroUsd / 1_000_000,
        ports: {
          agent: new SimAgent(behavior, key, attempt),
          gate: new SimGate(behavior, key, attempt),
          worktree: simWorktree,
        },
      });

      const t = res.telemetry;
      const costMicro = toMicroUsd(t.costUsd);
      this.store.patchRun(run.id, {
        status: res.merged ? RunStatus.Success : RunStatus.Failed,
        outcome: t.outcome,
        numTurns: t.numTurns,
        durationMs: t.durationMs,
        tokensIn: t.usage.inputTokens,
        tokensOut: t.usage.outputTokens,
        costMicroUsd: costMicro,
        gateResult: res.gate ? (res.gate as unknown as Record<string, unknown>) : null,
        endedAt: new Date().toISOString(),
      });
      if (res.gate) this.store.appendEvent(run.id, "gate", res.gate as unknown as Record<string, unknown>);
      this.store.appendEvent(run.id, "result", {
        outcome: t.outcome,
        subtype: t.outcome === "ok" ? "success" : t.outcome,
        total_cost_usd: t.costUsd,
        num_turns: t.numTurns,
        usage: { input_tokens: t.usage.inputTokens, output_tokens: t.usage.outputTokens },
        decision: res.decision.action,
        reason: res.decision.reason,
      });

      // Accumulate telemetry onto the task.
      const newTokensIn = task.tokensIn + t.usage.inputTokens;
      const newTokensOut = task.tokensOut + t.usage.outputTokens;
      const newCost = task.costMicroUsd + costMicro;

      if (res.decision.action === "merge") {
        this.store.patchTask(taskId, { status: TaskStatus.Done, attempts: attempt, feedback: null, tokensIn: newTokensIn, tokensOut: newTokensOut, costMicroUsd: newCost });
        return;
      }
      if (res.decision.action === "retry") {
        this.store.patchTask(taskId, { status: TaskStatus.Queued, attempts: attempt, feedback: res.feedback, tokensIn: newTokensIn, tokensOut: newTokensOut, costMicroUsd: newCost });
        await sleep(Math.min(res.decision.delayMs, 1200)); // cap the demo wait
        continue;
      }
      // fail | escalate
      this.store.patchTask(taskId, { status: TaskStatus.Failed, attempts: attempt, feedback: res.feedback, tokensIn: newTokensIn, tokensOut: newTokensOut, costMicroUsd: newCost });
      return;
    }
  }

  private buildPrompt(task: TaskView): string {
    const fb = task.feedback ? `\n\nPrior attempt feedback (fix this):\n${task.feedback}` : "";
    return `Task: ${task.title}\n\n${task.description}\n\nAcceptance: ${task.acceptance}${fb}`;
  }
}
