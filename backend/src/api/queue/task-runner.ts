import { ConnectionOptions, Job, Queue, Worker } from "bullmq";
import { planRecovery, RecoveryPlan } from "../../engine/reconcile";
import { DagTask } from "../../engine/types";

/**
 * Durable task queue (BullMQ) — the production replacement for the in-process
 * supervisor loop. Each job is one attempt of one task; retries are re-enqueued with
 * a delay; concurrency is bounded so we never spawn more agents than allowed. On boot
 * `reconcile` re-enqueues anything a crash left mid-flight (snapshot recovery).
 *
 * The actual work is injected as `execOneAttempt`, so this layer stays free of engine
 * details and the same executor is reused by the in-memory path.
 */
export interface TaskJobData {
  taskId: string;
}

/** Result of running one attempt: a delay means "retry", undefined means "terminal". */
export interface AttemptResult {
  requeueDelayMs?: number;
}

export function parseRedisUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname || "localhost",
    port: u.port ? Number(u.port) : 6379,
    ...(u.password ? { password: u.password } : {}),
  };
}

export class TaskRunner {
  private readonly queue: Queue<TaskJobData>;
  private worker?: Worker<TaskJobData>;

  constructor(
    private readonly connection: ConnectionOptions,
    private readonly execOneAttempt: (taskId: string) => Promise<AttemptResult>,
    private readonly concurrency = 2,
    private readonly queueName = "task-run",
  ) {
    this.queue = new Queue<TaskJobData>(this.queueName, { connection });
  }

  async enqueue(taskId: string, delayMs = 0): Promise<void> {
    await this.queue.add(
      "run",
      { taskId },
      { delay: delayMs, attempts: 1, removeOnComplete: 500, removeOnFail: 500 },
    );
  }

  /** Start consuming. A job runs one attempt; a retry re-enqueues itself with backoff. */
  start(): void {
    this.worker = new Worker<TaskJobData>(
      this.queueName,
      async (job: Job<TaskJobData>) => {
        const result = await this.execOneAttempt(job.data.taskId);
        if (result.requeueDelayMs !== undefined) {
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
