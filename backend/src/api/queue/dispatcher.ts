import { Logger } from "@nestjs/common";

/**
 * How one attempt of one task gets scheduled. Two implementations:
 *  - InlineDispatcher — in-process, bounded concurrency (zero-setup demo).
 *  - TaskRunner       — BullMQ/Redis, durable across restarts (production).
 *
 * The orchestrator only ever calls `enqueue` and hands over an executor, so switching
 * QUEUE=inline → bullmq changes nothing about how a task is run.
 */

/** Result of running one attempt: a delay means "retry", undefined means "terminal". */
export interface AttemptResult {
  requeueDelayMs?: number;
}

export type AttemptExecutor = (taskId: string) => Promise<AttemptResult>;

export interface Dispatcher {
  enqueue(taskId: string, delayMs?: number): Promise<void>;
  start(): void | Promise<void>;
  close(): Promise<void>;
}

/**
 * In-process queue: a bounded worker pool with delayed re-enqueue for retries.
 * `drain()` resolves when nothing is queued, delayed or running — the hook tests and
 * scripted runs use to await a whole project.
 */
export class InlineDispatcher implements Dispatcher {
  private readonly log = new Logger(InlineDispatcher.name);
  private readonly queue: string[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private running = 0;
  private idleWaiters: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly exec: AttemptExecutor,
    private readonly concurrency = 2,
  ) {}

  start(): void {
    /* nothing to boot — work starts when it is enqueued */
  }

  async enqueue(taskId: string, delayMs = 0): Promise<void> {
    if (this.closed) return;
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.queue.push(taskId);
        this.pump();
      }, delayMs);
      // Do not keep the process alive just for a pending retry.
      timer.unref?.();
      this.timers.add(timer);
      return;
    }
    this.queue.push(taskId);
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.running < this.concurrency && this.queue.length > 0) {
      const taskId = this.queue.shift()!;
      this.running++;
      void this.exec(taskId)
        .then((r) => {
          if (r?.requeueDelayMs !== undefined) return this.enqueue(taskId, r.requeueDelayMs);
          return undefined;
        })
        .catch((e) => this.log.error(`attempt for task ${taskId} threw: ${(e as Error).message}`))
        .finally(() => {
          this.running--;
          this.pump();
          this.settleIdle();
        });
    }
    this.settleIdle();
  }

  private get idle(): boolean {
    return this.running === 0 && this.queue.length === 0 && this.timers.size === 0;
  }

  private settleIdle(): void {
    if (!this.idle || this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  /** Resolve once every enqueued / delayed / running attempt has finished. */
  drain(): Promise<void> {
    if (this.idle) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.queue.length = 0;
  }
}
