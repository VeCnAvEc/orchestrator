import { TaskStatus } from "../entities/enums";
import { DagTask } from "./types";

/**
 * Snapshot recovery. On daemon boot the durable state (Postgres tasks + Redis jobs)
 * is the snapshot; anything left mid-flight by a crash must be reconciled so no task
 * is silently stuck. This is the pure decision — the queue layer executes it.
 *
 * - `running`  → the worker died mid-run. Its git worktree is orphaned (destroy it)
 *                and the task is reset to `queued` and re-enqueued (runs are idempotent).
 * - `queued`   → the job may have been lost with the queue; re-enqueue to be safe.
 * - `planned`  → will be scheduled normally once deps are `done`; leave it.
 * - `done` / `failed` → terminal; never touched.
 */
export interface RecoveryPlan {
  /** Tasks to (re-)enqueue for execution. */
  requeue: string[];
  /** Tasks that were `running` and must be reset to `queued` + have worktrees torn down. */
  resetFromRunning: string[];
}

export function planRecovery(tasks: DagTask[]): RecoveryPlan {
  const requeue: string[] = [];
  const resetFromRunning: string[] = [];

  for (const t of tasks) {
    if (t.status === TaskStatus.Running) {
      resetFromRunning.push(t.id);
      requeue.push(t.id);
    } else if (t.status === TaskStatus.Queued) {
      requeue.push(t.id);
    }
    // planned / done / failed: nothing to recover.
  }

  return { requeue, resetFromRunning };
}
