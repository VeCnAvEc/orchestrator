import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Two features, one schema step.
 *
 * 1. **Brownfield / spec-driven columns on `project`** — which branch tasks merge into
 *    (an adopted repo may live on `master` or `develop`), whether the plan is a
 *    greenfield build or a delta on existing code, and the slug of the change proposal
 *    committed to the target repo.
 *
 * 2. **Agent memory** as a bi-temporal knowledge graph:
 *    - `memory_entity` — the things a project talks about (files, modules, tools,
 *      conventions, tasks).
 *    - `memory_fact` — edges `subject —predicate→ object` with BOTH time axes:
 *      `validFrom/validTo` (when the fact was true in the world) and
 *      `recordedAt/invalidatedAt` (when the system learned/unlearned it). A contradicted
 *      fact is invalidated, never deleted, so "what did we believe in March" stays answerable.
 *    - `memory_episode` — what happened in a run (the episodic layer).
 *    Both fact and episode carry a generated `tsv` column for lexical recall; vector
 *    recall lives in Qdrant and is keyed by these ids.
 */
export class BrownfieldAndMemory1730000100000 implements MigrationInterface {
  name = "BrownfieldAndMemory1730000100000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "project" ADD COLUMN "baseBranch" text`);
    await q.query(`ALTER TABLE "project" ADD COLUMN "planMode" text`);
    await q.query(`ALTER TABLE "project" ADD COLUMN "changeSlug" text`);

    await q.query(`
      CREATE TABLE "memory_entity" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "projectId" uuid NOT NULL,
        "name" text NOT NULL,
        "type" text NOT NULL DEFAULT 'thing',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_memory_entity" PRIMARY KEY ("id"),
        CONSTRAINT "FK_memory_entity_project" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`CREATE UNIQUE INDEX "UQ_memory_entity_project_name" ON "memory_entity" ("projectId", "name")`);

    await q.query(`
      CREATE TABLE "memory_fact" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "projectId" uuid NOT NULL,
        "subjectId" uuid NOT NULL,
        "predicate" text NOT NULL,
        "objectId" uuid,
        "objectText" text NOT NULL DEFAULT '',
        "statement" text NOT NULL,
        "confidence" real NOT NULL DEFAULT 1,
        "taskId" uuid,
        "runId" uuid,
        "validFrom" timestamptz NOT NULL DEFAULT now(),
        "validTo" timestamptz,
        "recordedAt" timestamptz NOT NULL DEFAULT now(),
        "invalidatedAt" timestamptz,
        -- Paths are indexed twice: raw ("src/parser.js" is one Postgres token) and
        -- separator-split, so a query for "parser" finds a fact about src/parser.js.
        "tsv" tsvector GENERATED ALWAYS AS (
          to_tsvector('simple', "statement" || ' ' || regexp_replace("statement", '[/._-]+', ' ', 'g'))
        ) STORED,
        CONSTRAINT "PK_memory_fact" PRIMARY KEY ("id"),
        CONSTRAINT "FK_memory_fact_project" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_memory_fact_subject" FOREIGN KEY ("subjectId") REFERENCES "memory_entity"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_memory_fact_object" FOREIGN KEY ("objectId") REFERENCES "memory_entity"("id") ON DELETE SET NULL
      )
    `);
    await q.query(`CREATE INDEX "IDX_memory_fact_project" ON "memory_fact" ("projectId")`);
    await q.query(`CREATE INDEX "IDX_memory_fact_subject" ON "memory_fact" ("subjectId", "predicate")`);
    await q.query(`CREATE INDEX "IDX_memory_fact_tsv" ON "memory_fact" USING GIN ("tsv")`);

    await q.query(`
      CREATE TABLE "memory_episode" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "projectId" uuid NOT NULL,
        "taskId" uuid,
        "runId" uuid,
        "title" text NOT NULL,
        "summary" text NOT NULL,
        "outcome" text,
        "occurredAt" timestamptz NOT NULL DEFAULT now(),
        "recordedAt" timestamptz NOT NULL DEFAULT now(),
        "tsv" tsvector GENERATED ALWAYS AS (
          to_tsvector(
            'simple',
            "title" || ' ' || "summary" || ' ' || regexp_replace("title" || ' ' || "summary", '[/._-]+', ' ', 'g')
          )
        ) STORED,
        CONSTRAINT "PK_memory_episode" PRIMARY KEY ("id"),
        CONSTRAINT "FK_memory_episode_project" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`CREATE INDEX "IDX_memory_episode_project" ON "memory_episode" ("projectId")`);
    await q.query(`CREATE INDEX "IDX_memory_episode_tsv" ON "memory_episode" USING GIN ("tsv")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "memory_episode"`);
    await q.query(`DROP TABLE "memory_fact"`);
    await q.query(`DROP TABLE "memory_entity"`);
    await q.query(`ALTER TABLE "project" DROP COLUMN "changeSlug"`);
    await q.query(`ALTER TABLE "project" DROP COLUMN "planMode"`);
    await q.query(`ALTER TABLE "project" DROP COLUMN "baseBranch"`);
  }
}
