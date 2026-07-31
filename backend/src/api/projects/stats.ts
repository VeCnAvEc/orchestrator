import { RunStatus, TaskStatus } from "../../entities/enums";
import { IStore } from "../store/store.interface";
import { ProjectView, RunView, TaskView } from "../store/types";

/**
 * Everything the board needs to answer "how is this going, and where is the money
 * going" — computed from the run history, which is the evidence, not from counters
 * someone might forget to update.
 *
 * Deliberately includes the unflattering numbers: how many attempts were wasted, how
 * often the gate rejected work, what a task costs on average including its retries.
 */

export interface Bucket {
  runs: number;
  costMicroUsd: number;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
}

export interface ProjectStats {
  projectId: string;
  status: string;
  tasks: {
    total: number;
    byStatus: Record<string, number>;
    /** Tasks that needed more than one attempt (and how many attempts in total). */
    retried: number;
    attempts: number;
    /** Tasks holding an operator-granted extra allowance. */
    boosted: number;
    boostMicroUsd: number;
  };
  runs: {
    total: number;
    success: number;
    failed: number;
    /** Driver classification: ok | incomplete | retryable | fatal. */
    byOutcome: Record<string, number>;
    /** Runs cut off at the turn/time limit — the expensive failure mode. */
    cutOff: number;
  };
  gate: { ran: number; passed: number; failed: number; passRate: number; failedStages: Record<string, number> };
  cost: {
    totalMicroUsd: number;
    budgetMicroUsd: number;
    /** Share of the project budget used, 0..1 (0 when the budget is unlimited). */
    budgetUsed: number;
    /** Spend that produced no merge — retries, cut-offs, rejected work. */
    wastedMicroUsd: number;
    avgPerDoneTaskMicroUsd: number;
    byRole: Record<string, Bucket>;
    byModel: Record<string, Bucket>;
  };
  tokens: { in: number; out: number };
  time: {
    createdAt: string;
    updatedAt: string;
    elapsedMs: number;
    /** Wall-clock actually spent inside agent runs (sum of run durations). */
    agentMs: number;
    longestRunMs: number;
  };
}

const emptyBucket = (): Bucket => ({ runs: 0, costMicroUsd: 0, tokensIn: 0, tokensOut: 0, durationMs: 0 });

function add(into: Record<string, Bucket>, key: string, run: RunView): void {
  const b = (into[key] ??= emptyBucket());
  b.runs++;
  b.costMicroUsd += run.costMicroUsd;
  b.tokensIn += run.tokensIn;
  b.tokensOut += run.tokensOut;
  b.durationMs += run.durationMs;
}

export async function computeStats(store: IStore, project: ProjectView): Promise<ProjectStats> {
  const tasks: TaskView[] = await store.listTasks(project.id);
  const runsPerTask = await Promise.all(tasks.map((t) => store.listRuns(t.id)));
  const runs: RunView[] = runsPerTask.flat();

  const byStatus: Record<string, number> = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;

  const byOutcome: Record<string, number> = {};
  const failedStages: Record<string, number> = {};
  const byRole: Record<string, Bucket> = {};
  const byModel: Record<string, Bucket> = {};

  let gateRan = 0;
  let gatePassed = 0;
  let cutOff = 0;
  let wasted = 0;
  let longestRunMs = 0;

  for (const run of runs) {
    const outcome = run.outcome ?? "unknown";
    byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
    if (outcome === "incomplete") cutOff++;
    if (run.status !== RunStatus.Success) wasted += run.costMicroUsd;
    longestRunMs = Math.max(longestRunMs, run.durationMs);
    add(byRole, run.role, run);
    add(byModel, run.model ?? "unknown", run);

    const gate = run.gateResult as { passed?: boolean; stages?: Array<{ name: string; passed: boolean }> } | null;
    if (gate) {
      gateRan++;
      if (gate.passed) gatePassed++;
      else {
        const red = gate.stages?.find((st) => !st.passed);
        if (red) failedStages[red.name] = (failedStages[red.name] ?? 0) + 1;
      }
    }
  }

  const doneTasks = tasks.filter((t) => t.status === TaskStatus.Done);
  const attempts = tasks.reduce((sum, t) => sum + t.attempts, 0);
  const boostMicroUsd = tasks.reduce((sum, t) => sum + t.budgetBoostMicroUsd, 0);
  const elapsedEnd =
    project.status === "done" || project.status === "failed" ? Date.parse(project.updatedAt) : Date.now();

  return {
    projectId: project.id,
    status: project.status,
    tasks: {
      total: tasks.length,
      byStatus,
      retried: tasks.filter((t) => t.attempts > 1).length,
      attempts,
      boosted: tasks.filter((t) => t.budgetBoostMicroUsd > 0).length,
      boostMicroUsd,
    },
    runs: {
      total: runs.length,
      success: runs.filter((r) => r.status === RunStatus.Success).length,
      failed: runs.filter((r) => r.status === RunStatus.Failed).length,
      byOutcome,
      cutOff,
    },
    gate: {
      ran: gateRan,
      passed: gatePassed,
      failed: gateRan - gatePassed,
      passRate: gateRan ? gatePassed / gateRan : 0,
      failedStages,
    },
    cost: {
      totalMicroUsd: project.costMicroUsd,
      budgetMicroUsd: project.budgetMicroUsd,
      budgetUsed: project.budgetMicroUsd > 0 ? project.costMicroUsd / project.budgetMicroUsd : 0,
      wastedMicroUsd: wasted,
      avgPerDoneTaskMicroUsd: doneTasks.length
        ? Math.round(doneTasks.reduce((s, t) => s + t.costMicroUsd, 0) / doneTasks.length)
        : 0,
      byRole,
      byModel,
    },
    tokens: { in: project.tokensIn, out: project.tokensOut },
    time: {
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      elapsedMs: Math.max(0, elapsedEnd - Date.parse(project.createdAt)),
      agentMs: runs.reduce((s, r) => s + r.durationMs, 0),
      longestRunMs,
    },
  };
}
