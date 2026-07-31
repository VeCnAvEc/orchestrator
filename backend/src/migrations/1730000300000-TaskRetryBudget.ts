import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Extra budget granted to a single task when a human revives it.
 *
 * A task that failed on its money cap has already spent its allowance, so reviving it
 * without granting more would fail it again on the first check. The boost is additive
 * and per task: the effective cap is `role cap + boost`, and every revive adds another
 * allowance — visible, auditable, and impossible to confuse with the project budget.
 */
export class TaskRetryBudget1730000300000 implements MigrationInterface {
  name = "TaskRetryBudget1730000300000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "task" ADD COLUMN "budgetBoostMicroUsd" bigint NOT NULL DEFAULT 0`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "task" DROP COLUMN "budgetBoostMicroUsd"`);
  }
}
