import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Two additions that both widen an enum:
 *
 *  - **#13** a `designer` agent role — owns look & feel, layout, design tokens and
 *    component polish, so UI quality stops being a side effect of the frontend task.
 *  - **#14** the human-required lane: a task can be parked in `needs_human` with the
 *    instructions a human needs (`humanRequest`), and a project whose only remaining
 *    work is human-blocked reports `needs_human` instead of pretending to run.
 *
 * Postgres cannot add an enum value inside a transaction that also uses it, and
 * `ADD VALUE IF NOT EXISTS` is idempotent — which is what keeps this safe to re-run
 * against the shared database the integration tests use.
 */
export class DesignerRoleAndHumanLane1730000500000 implements MigrationInterface {
  name = "DesignerRoleAndHumanLane1730000500000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TYPE "agent_role" ADD VALUE IF NOT EXISTS 'designer'`);
    await q.query(`ALTER TYPE "task_status" ADD VALUE IF NOT EXISTS 'needs_human'`);
    await q.query(`ALTER TYPE "project_status" ADD VALUE IF NOT EXISTS 'needs_human'`);
    await q.query(`ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "humanRequest" jsonb`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Postgres has no DROP VALUE for an enum; the added labels stay (harmless), the
    // column is what actually carries data.
    await q.query(`ALTER TABLE "task" DROP COLUMN IF EXISTS "humanRequest"`);
  }
}
