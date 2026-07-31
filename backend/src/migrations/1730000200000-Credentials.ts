import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Credentials the agents may be granted, and the per-project policy that decides how
 * far they may act with them.
 *
 * The value is stored **sealed** (AES-256-GCM: ciphertext + iv + tag), never in the
 * clear, and the API never returns it — only `hint` (a mask like `ghp••••1a2b`) leaves
 * the server. `roles` scopes a credential to the roles that need it, mirroring the tool
 * grants in agents/manifest.json; an empty array means every role.
 *
 * `project.allowPush` is deliberately per project and off by default: pushing is the
 * one action in this system that leaves the machine.
 */
export class Credentials1730000200000 implements MigrationInterface {
  name = "Credentials1730000200000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "project" ADD COLUMN "allowPush" boolean NOT NULL DEFAULT false`);

    await q.query(`
      CREATE TABLE "credential" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        -- NULL = available to every project (a personal GitHub token, say).
        "projectId" uuid,
        "name" text NOT NULL,
        -- env | ssh
        "kind" text NOT NULL DEFAULT 'env',
        "description" text NOT NULL DEFAULT '',
        "roles" jsonb NOT NULL DEFAULT '[]',
        "ciphertext" text NOT NULL,
        "iv" text NOT NULL,
        "tag" text NOT NULL,
        "hint" text NOT NULL DEFAULT '',
        "lastUsedAt" timestamptz,
        "lastUsedRunId" uuid,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_credential" PRIMARY KEY ("id"),
        CONSTRAINT "FK_credential_project" FOREIGN KEY ("projectId") REFERENCES "project"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`CREATE INDEX "IDX_credential_project" ON "credential" ("projectId")`);
    // One name per scope: re-adding a token replaces it instead of silently shadowing.
    await q.query(
      `CREATE UNIQUE INDEX "UQ_credential_project_name" ON "credential" ("projectId", "name") WHERE "projectId" IS NOT NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_credential_global_name" ON "credential" ("name") WHERE "projectId" IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "credential"`);
    await q.query(`ALTER TABLE "project" DROP COLUMN "allowPush"`);
  }
}
