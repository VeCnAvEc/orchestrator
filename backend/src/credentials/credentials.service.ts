import { Inject, Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import { AgentRole } from "../entities/enums";
import { maskSecret, SecretBox } from "../common/secret-box";
import { DATA_SOURCE } from "../api/store/store.module";

/**
 * The credential store: what an agent may be handed, and nothing more.
 *
 * Design rules that are not negotiable here:
 *  - values are sealed with the master key before they touch the database;
 *  - `list()` returns masks, never values — the API has no endpoint that reveals one;
 *  - `grantsFor()` resolves what a *specific run* gets, filtered by project and role;
 *  - every grant is stamped (`lastUsedAt`, `lastUsedRunId`) so use is auditable.
 */

export type CredentialKind = "env" | "ssh";

export interface CredentialView {
  id: string;
  projectId: string | null;
  name: string;
  kind: CredentialKind;
  description: string;
  roles: string[];
  /** Masked value, e.g. `ghp••••1a2b` — enough to recognize, useless to an attacker. */
  hint: string;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CredentialInput {
  projectId?: string | null;
  name: string;
  kind?: CredentialKind;
  description?: string;
  roles?: string[];
  value: string;
}

/** A credential resolved for one run, with its plaintext value. Never serialized. */
export interface Grant {
  id: string;
  name: string;
  kind: CredentialKind;
  value: string;
}

interface CredentialRow {
  id: string;
  projectId: string | null;
  name: string;
  kind: string;
  description: string;
  roles: string[] | null;
  ciphertext: string;
  iv: string;
  tag: string;
  hint: string;
  lastUsedAt: Date | string | null;
  createdAt: Date | string;
}

const iso = (d: Date | string | null): string | null =>
  d === null ? null : typeof d === "string" ? d : d.toISOString();

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result) && Array.isArray(result[0])) return result[0] as T[];
  return (result ?? []) as T[];
}

export class CredentialsUnavailableError extends Error {}

@Injectable()
export class CredentialsService {
  private readonly log = new Logger(CredentialsService.name);
  private readonly box: SecretBox | null;

  constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource | null) {
    this.box = SecretBox.fromEnv();
  }

  /** Credentials need Postgres (to store) and a master key (to seal). Both or nothing. */
  get available(): boolean {
    return Boolean(this.ds && this.box);
  }

  get unavailableReason(): string | null {
    if (!this.ds) return "credentials need STORE=postgres (the in-memory demo has nowhere safe to keep them)";
    if (!this.box) {
      return "credentials are disabled: set CREDENTIALS_KEY (base64, 32 bytes) — generate with: openssl rand -base64 32";
    }
    return null;
  }

  private require(): { ds: DataSource; box: SecretBox } {
    if (!this.ds || !this.box) throw new CredentialsUnavailableError(this.unavailableReason ?? "unavailable");
    return { ds: this.ds, box: this.box };
  }

  private view(row: CredentialRow): CredentialView {
    return {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      kind: (row.kind as CredentialKind) ?? "env",
      description: row.description,
      roles: row.roles ?? [],
      hint: row.hint,
      lastUsedAt: iso(row.lastUsedAt),
      createdAt: iso(row.createdAt)!,
    };
  }

  /**
   * Store (or replace) a credential. Replacing is deliberate: re-adding `GITHUB_TOKEN`
   * rotates it rather than creating a second one that silently shadows the first.
   */
  async put(input: CredentialInput): Promise<CredentialView> {
    const { ds, box } = this.require();
    const name = input.name.trim();
    if (!name) throw new Error("credential name is required");
    if (!input.value.trim()) throw new Error("credential value is required");

    const sealed = box.seal(input.value);
    const hint = maskSecret(input.value);
    const roles = JSON.stringify(input.roles ?? []);
    const kind: CredentialKind = input.kind ?? "env";
    const projectId = input.projectId ?? null;

    const conflict = projectId
      ? `("projectId", "name") WHERE "projectId" IS NOT NULL`
      : `("name") WHERE "projectId" IS NULL`;

    const rows = rowsOf<CredentialRow>(
      await ds.query(
        `INSERT INTO "credential"
           ("projectId", "name", "kind", "description", "roles", "ciphertext", "iv", "tag", "hint")
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
         ON CONFLICT ${conflict} DO UPDATE SET
           "kind" = EXCLUDED."kind",
           "description" = EXCLUDED."description",
           "roles" = EXCLUDED."roles",
           "ciphertext" = EXCLUDED."ciphertext",
           "iv" = EXCLUDED."iv",
           "tag" = EXCLUDED."tag",
           "hint" = EXCLUDED."hint",
           "updatedAt" = now()
         RETURNING *`,
        [projectId, name, kind, input.description ?? "", roles, sealed.ciphertext, sealed.iv, sealed.tag, hint],
      ),
    );
    this.log.log(`credential ${name} (${kind}) stored for ${projectId ?? "all projects"}`);
    return this.view(rows[0]);
  }

  /** Masked list: global credentials plus the ones scoped to this project. */
  async list(projectId?: string | null): Promise<CredentialView[]> {
    const { ds } = this.require();
    const rows = rowsOf<CredentialRow>(
      projectId
        ? await ds.query(
            `SELECT * FROM "credential" WHERE "projectId" IS NULL OR "projectId" = $1 ORDER BY "projectId" NULLS FIRST, "name"`,
            [projectId],
          )
        : await ds.query(`SELECT * FROM "credential" ORDER BY "projectId" NULLS FIRST, "name"`),
    );
    return rows.map((r) => this.view(r));
  }

  async remove(id: string): Promise<boolean> {
    const { ds } = this.require();
    const rows = rowsOf<{ id: string }>(
      await ds.query(`DELETE FROM "credential" WHERE "id" = $1 RETURNING "id"`, [id]),
    );
    return rows.length > 0;
  }

  /**
   * What a specific run may use: global + project credentials, filtered by role.
   * Decryption happens here and nowhere else, and the values never leave the process.
   */
  async grantsFor(projectId: string, role: AgentRole | string, runId?: string): Promise<Grant[]> {
    if (!this.available) return [];
    const { ds, box } = this.require();
    const rows = rowsOf<CredentialRow>(
      await ds.query(
        `SELECT * FROM "credential" WHERE "projectId" IS NULL OR "projectId" = $1 ORDER BY "name"`,
        [projectId],
      ),
    );

    const grants: Grant[] = [];
    for (const row of rows) {
      const roles = row.roles ?? [];
      if (roles.length && !roles.includes(String(role))) continue; // not for this role
      try {
        grants.push({
          id: row.id,
          name: row.name,
          kind: (row.kind as CredentialKind) ?? "env",
          value: box.open({ ciphertext: row.ciphertext, iv: row.iv, tag: row.tag }),
        });
      } catch (e) {
        // A credential sealed with a different master key must not break the run.
        this.log.warn(`skipping credential ${row.name}: ${(e as Error).message}`);
      }
    }
    if (grants.length) await this.stampUsage(grants.map((g) => g.id), runId);
    return grants;
  }

  private async stampUsage(ids: string[], runId?: string): Promise<void> {
    const { ds } = this.require();
    await ds
      .query(
        `UPDATE "credential" SET "lastUsedAt" = now(), "lastUsedRunId" = $2 WHERE "id" = ANY($1::uuid[])`,
        [ids, runId ?? null],
      )
      .catch(() => undefined);
  }
}
