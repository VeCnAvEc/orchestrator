import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `task.model` — the model the task's current (or last) attempt runs on.
 *
 * The value already exists per run; this is the denormalised copy the board reads to put
 * a model badge on every card without fetching each task's run history. Backfilled from
 * the newest run of each task so tasks that already ran keep their answer.
 */
export class TaskModel1730000600000 implements MigrationInterface {
  name = "TaskModel1730000600000";

  public async up(q: QueryRunner): Promise<void> {
    // IF NOT EXISTS keeps this safe to re-run (concurrent integration tests share one DB).
    await q.query(`ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "model" text`);
    await q.query(`
      UPDATE "task" t
      SET "model" = r."model"
      FROM (
        SELECT DISTINCT ON ("taskId") "taskId", "model"
        FROM "run"
        ORDER BY "taskId", "attempt" DESC
      ) r
      WHERE r."taskId" = t."id" AND t."model" IS NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "task" DROP COLUMN IF EXISTS "model"`);
  }
}
