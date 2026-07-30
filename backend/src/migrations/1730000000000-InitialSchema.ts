import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Initial schema: project / task / run / event.
 * Money is stored as integer micro-USD (bigint); time as timestamptz.
 * See agents/skills/database.md for the conventions this encodes.
 */
export class InitialSchema1730000000000 implements MigrationInterface {
  name = "InitialSchema1730000000000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "project_status" AS ENUM ('intake','planning','running','done','failed','paused')`);
    await q.query(`CREATE TYPE "task_status" AS ENUM ('planned','queued','running','done','failed')`);
    await q.query(`CREATE TYPE "run_status" AS ENUM ('running','success','failed','killed')`);
    await q.query(`CREATE TYPE "agent_role" AS ENUM ('planner','backend','frontend','qa','security','validator')`);

    await q.query(`
      CREATE TABLE "project" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "name" text NOT NULL,
        "spec" text NOT NULL,
        "status" "project_status" NOT NULL DEFAULT 'intake',
        "progress" real NOT NULL DEFAULT 0,
        "repoDir" text,
        "budgetMicroUsd" bigint NOT NULL DEFAULT 0,
        "spentMicroUsd" bigint NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_project" PRIMARY KEY ("id")
      )`);
    await q.query(`CREATE INDEX "IDX_project_status" ON "project" ("status")`);

    await q.query(`
      CREATE TABLE "task" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "projectId" uuid NOT NULL,
        "title" text NOT NULL,
        "description" text NOT NULL,
        "acceptance" text NOT NULL DEFAULT '',
        "role" "agent_role" NOT NULL DEFAULT 'backend',
        "status" "task_status" NOT NULL DEFAULT 'planned',
        "deps" jsonb NOT NULL DEFAULT '[]',
        "attempts" integer NOT NULL DEFAULT 0,
        "feedback" text,
        "tokensIn" bigint NOT NULL DEFAULT 0,
        "tokensOut" bigint NOT NULL DEFAULT 0,
        "costMicroUsd" bigint NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_task" PRIMARY KEY ("id"),
        CONSTRAINT "FK_task_project" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE CASCADE
      )`);
    await q.query(`CREATE INDEX "IDX_task_projectId" ON "task" ("projectId")`);
    await q.query(`CREATE INDEX "IDX_task_status" ON "task" ("status")`);
    await q.query(`CREATE INDEX "IDX_task_project_status" ON "task" ("projectId","status")`);

    await q.query(`
      CREATE TABLE "run" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "taskId" uuid NOT NULL,
        "attempt" integer NOT NULL,
        "role" "agent_role" NOT NULL,
        "model" text,
        "branch" text,
        "status" "run_status" NOT NULL DEFAULT 'running',
        "outcome" text,
        "numTurns" integer NOT NULL DEFAULT 0,
        "durationMs" integer NOT NULL DEFAULT 0,
        "tokensIn" bigint NOT NULL DEFAULT 0,
        "tokensOut" bigint NOT NULL DEFAULT 0,
        "costMicroUsd" bigint NOT NULL DEFAULT 0,
        "sessionId" text,
        "gateResult" jsonb,
        "transcriptRef" text,
        "startedAt" timestamptz NOT NULL DEFAULT now(),
        "endedAt" timestamptz,
        CONSTRAINT "PK_run" PRIMARY KEY ("id"),
        CONSTRAINT "FK_run_task" FOREIGN KEY ("taskId") REFERENCES "task"("id") ON DELETE CASCADE
      )`);
    await q.query(`CREATE INDEX "IDX_run_taskId" ON "run" ("taskId")`);

    await q.query(`
      CREATE TABLE "event" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "runId" uuid NOT NULL,
        "seq" integer NOT NULL,
        "type" text NOT NULL,
        "payload" jsonb NOT NULL,
        "ts" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_event" PRIMARY KEY ("id"),
        CONSTRAINT "FK_event_run" FOREIGN KEY ("runId") REFERENCES "run"("id") ON DELETE CASCADE
      )`);
    await q.query(`CREATE INDEX "IDX_event_runId" ON "event" ("runId")`);
    await q.query(`CREATE INDEX "IDX_event_run_seq" ON "event" ("runId","seq")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "event"`);
    await q.query(`DROP TABLE "run"`);
    await q.query(`DROP TABLE "task"`);
    await q.query(`DROP TABLE "project"`);
    await q.query(`DROP TYPE "agent_role"`);
    await q.query(`DROP TYPE "run_status"`);
    await q.query(`DROP TYPE "task_status"`);
    await q.query(`DROP TYPE "project_status"`);
  }
}
