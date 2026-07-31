import { randomUUID } from "node:crypto";
import { ConnectionOptions, Job, Queue, Worker } from "bullmq";
import { planRecovery, RecoveryPlan } from "../../engine/reconcile";
import { DagTask } from "../../engine/types";
import { AttemptExecutor, Dispatcher } from "./dispatcher";

/**
 * Durable task queue (BullMQ) — the production dispatcher. Each job is one attempt of
 * one task; retries are re-enqueued with a delay; concurrency is bounded so we never
 * spawn more agents than allowed. Jobs survive a crash in Redis, and on boot
 * `reconcile` re-enqueues whatever was left mid-flight (snapshot recovery).
 *
 * The actual work is injected as `execOneAttempt`, so this layer stays free of engine
 * details and the same executor is reused by the in-process dispatcher.
 */
export interface TaskJobData {
  taskId: string;
  /** Attempt this job represents — only used to make the job id unique. */
  attempt?: number;
}

export function parseRedisUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname || "localhost",
    port: u.port ? Number(u.port) : 6379,
    ...(u.password ? { password: u.password } : {}),
  };
}

export class TaskRunner implements Dispatcher {
  private readonly queue: Queue<TaskJobData>;
  private worker?: Worker<TaskJobData>;
  /** Monotonic per-task counter so a retry gets a fresh job id. */
  private readonly seq = new Map<string, number>();
  /**
   * Unique per process. Job ids must dedupe *within* a run of the daemon but must NOT
   * collide with ids left in Redis by a previous one: BullMQ silently ignores an `add`
   * whose job id already exists (including in the completed set), which would leave a
   * recovered task sitting in `queued` with nothing ever picking it up.
   */
  private readonly bootId = randomUUID().slice(0, 8);

  constructor(
    private readonly connection: ConnectionOptions,
    private readonly execOneAttempt: AttemptExecutor,
    private readonly concurrency = 2,
    private readonly queueName = "task-run",
  ) {
    this.queue = new Queue<TaskJobData>(this.queueName, { connection });
  }

  async enqueue(taskId: string, delayMs = 0): Promise<void> {
    const attempt = (this.seq.get(taskId) ?? 0) + 1;
    this.seq.set(taskId, attempt);
    await this.queue.add(
      "run",
      { taskId, attempt },
      {
        delay: delayMs,
        attempts: 1,
        // Dedupe within this process; the boot id keeps it clear of older records.
        jobId: `${taskId}#${attempt}#${this.bootId}`,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }

  /** Start consuming. A job runs one attempt; a retry re-enqueues itself with backoff. */
  start(): void {
    this.worker = new Worker<TaskJobData>(
      this.queueName,
      async (job: Job<TaskJobData>) => {
        const result = await this.execOneAttempt(job.data.taskId);
        if (result?.requeueDelayMs !== undefined) {
          await this.enqueue(job.data.taskId, result.requeueDelayMs);
        }
      },
      { connection: this.connection, concurrency: this.concurrency },
    );
  }

  /**
   * Snapshot recovery on boot: reset interrupted `running` tasks and re-enqueue
   * everything that was in flight. `onReset` lets the caller persist the status
   * change + tear down orphan worktrees.
   */
  async reconcile(
    tasks: DagTask[],
    onReset: (taskId: string) => Promise<void>,
  ): Promise<RecoveryPlan> {
    const plan = planRecovery(tasks);
    for (const id of plan.resetFromRunning) await onReset(id);
    for (const id of plan.requeue) await this.enqueue(id);
    return plan;
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
  }
}
