import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Per-project skills: the instructions a project's agents follow on top of their role's.
 *
 * `source = 'library'` stores only a name and points at `agents/skills/<name>.md`, so the
 * shared library stays the one place that text lives. `source = 'custom'` carries its own
 * markdown — it belongs to this project and to nothing else. `roles` narrows a skill to
 * some roles; empty means every role.
 *
 * The unique key is (projectId, name): one project cannot hold the same skill twice, and
 * the cascade means deleting a project takes its skills with it.
 */
export class ProjectSkills1730000700000 implements MigrationInterface {
  name = "ProjectSkills1730000700000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "project_skill" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "projectId" uuid NOT NULL,
        "name" text NOT NULL,
        "source" text NOT NULL DEFAULT 'library',
        "content" text,
        "roles" jsonb NOT NULL DEFAULT '[]',
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_project_skill" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_project_skill_name" UNIQUE ("projectId", "name"),
        CONSTRAINT "FK_project_skill_project" FOREIGN KEY ("projectId")
          REFERENCES "project"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_project_skill_project" ON "project_skill" ("projectId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "project_skill"`);
  }
}
