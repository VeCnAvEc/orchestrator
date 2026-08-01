import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Per-task complexity tier, scheduling priority, and a progress marker.
 *
 * - `complexity` (1..6) is the planner-assigned difficulty; it drives the task's turn AND
 *   money budget, and the sum across tasks is the project's honest worst-case estimate.
 * - `priority` orders tasks that become ready at the same time (lower first).
 * - `progressCommits` records the task branch's commit count at the end of the last attempt,
 *   so auto-escalation can tell real progress (more commits) from looping (no new commits).
 */
export class TaskComplexityPriority1730000400000 implements MigrationInterface {
  name = "TaskComplexityPriority1730000400000";

  public async up(q: QueryRunner): Promise<void> {
    // IF NOT EXISTS keeps this safe to re-run (concurrent integration tests share one DB).
    await q.query(`ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "complexity" integer NOT NULL DEFAULT 3`);
    await q.query(`ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "priority" integer NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "progressCommits" integer NOT NULL DEFAULT 0`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "task" DROP COLUMN IF EXISTS "progressCommits"`);
    await q.query(`ALTER TABLE "task" DROP COLUMN IF EXISTS "priority"`);
    await q.query(`ALTER TABLE "task" DROP COLUMN IF EXISTS "complexity"`);
  }
}
