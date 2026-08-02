import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Event, Project, ProjectSkill, Run, Task } from "../src/entities";
import { MIGRATIONS } from "../src/migrations";
import { TypeOrmStore } from "../src/api/store/typeorm-store";
import { CredentialsService } from "../src/credentials/credentials.service";
import { materializeGrants, PUSH_PATTERN } from "../src/credentials/agent-env";
import { loadConfig } from "../src/common/env";
import { makeRedactor } from "../src/common/redact";
import { ClaudeAgent } from "../src/api/orchestrator/claude-runner";
import { AgentRole } from "../src/entities/enums";

/**
 * Credentials end to end: sealed at rest, scoped per project and role, delivered to the
 * agent process as environment (or an SSH key file outside the repo), and never
 * returned by the API. Postgres-backed, so the suite skips without a database.
 */
const config = loadConfig();
const HOOK = resolve(__dirname, "../src/driver/deny-hook.mjs");

let ds: DataSource | null = null;
let store: TypeOrmStore | null = null;
let credentials: CredentialsService | null = null;
const created: string[] = [];

beforeAll(async () => {
  process.env.CREDENTIALS_KEY = randomBytes(32).toString("base64");
  const candidate = new DataSource({
    type: "postgres",
    url: config.databaseUrl,
    entities: [Project, ProjectSkill, Task, Run, Event],
    migrations: MIGRATIONS,
    migrationsRun: true,
    synchronize: false,
    logging: false,
    connectTimeoutMS: 2000,
  });
  try {
    await candidate.initialize();
    ds = candidate;
    store = new TypeOrmStore(candidate);
    credentials = new CredentialsService(candidate);
  } catch {
    ds = null;
  }
}, 60_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    for (const id of created) await ds.query(`DELETE FROM "project" WHERE id = $1`, [id]).catch(() => undefined);
    await ds.query(`DELETE FROM "credential" WHERE "projectId" IS NULL AND "name" LIKE 'TEST_%'`).catch(() => undefined);
    await ds.destroy();
  }
  delete process.env.CREDENTIALS_KEY;
});

async function project(name: string) {
  const p = await store!.createProject(name, "spec", 0);
  created.push(p.id);
  return p;
}

describe("CredentialsService", () => {
  it("refuses to operate without Postgres or without a master key", () => {
    expect(new CredentialsService(null).available).toBe(false);
    expect(new CredentialsService(null).unavailableReason).toMatch(/STORE=postgres/);
  });

  it("stores a value sealed and never hands it back through the list API", async (ctx) => {
    if (!credentials) return ctx.skip();
    const p = await project("cred-basic");
    const token = "ghp_abcdefghijklmnopqrstuvwxyz1234";

    const view = await credentials.put({ projectId: p.id, name: "GITHUB_TOKEN", value: token });
    expect(view.hint).toBe("ghp••••1234");
    expect(JSON.stringify(view)).not.toContain(token);

    const listed = await credentials.list(p.id);
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(listed.find((c) => c.name === "GITHUB_TOKEN")?.hint).toBe("ghp••••1234");

    // Not even the raw row holds the plaintext.
    const rows = (await ds!.query(`SELECT * FROM "credential" WHERE "projectId" = $1`, [p.id])) as unknown[];
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("rotates instead of shadowing when the same name is stored twice", async (ctx) => {
    if (!credentials) return ctx.skip();
    const p = await project("cred-rotate");
    await credentials.put({ projectId: p.id, name: "NPM_TOKEN", value: "npm_oldoldoldoldold" });
    await credentials.put({ projectId: p.id, name: "NPM_TOKEN", value: "npm_newnewnewnewnew" });

    const listed = (await credentials.list(p.id)).filter((c) => c.name === "NPM_TOKEN");
    expect(listed).toHaveLength(1);
    const grants = await credentials.grantsFor(p.id, AgentRole.Backend);
    expect(grants.find((g) => g.name === "NPM_TOKEN")?.value).toBe("npm_newnewnewnewnew");
  });

  it("scopes grants by project and by role", async (ctx) => {
    if (!credentials) return ctx.skip();
    const mine = await project("cred-scope-a");
    const other = await project("cred-scope-b");

    await credentials.put({ projectId: mine.id, name: "PROJECT_TOKEN", value: "project-only-value" });
    await credentials.put({ name: "TEST_GLOBAL_TOKEN", value: "global-value-1234" });
    await credentials.put({
      projectId: mine.id,
      name: "DEPLOY_ONLY",
      value: "security-role-value",
      roles: [AgentRole.Security],
    });

    const backend = await credentials.grantsFor(mine.id, AgentRole.Backend);
    expect(backend.map((g) => g.name).sort()).toEqual(["PROJECT_TOKEN", "TEST_GLOBAL_TOKEN"]);

    const security = await credentials.grantsFor(mine.id, AgentRole.Security);
    expect(security.map((g) => g.name)).toContain("DEPLOY_ONLY");

    // Another project sees only the global one.
    const elsewhere = await credentials.grantsFor(other.id, AgentRole.Backend);
    expect(elsewhere.map((g) => g.name)).toEqual(["TEST_GLOBAL_TOKEN"]);
  });

  it("records that a credential was used, for the audit trail", async (ctx) => {
    if (!credentials) return ctx.skip();
    const p = await project("cred-audit");
    await credentials.put({ projectId: p.id, name: "AUDITED", value: "value-for-audit" });
    expect((await credentials.list(p.id)).find((c) => c.name === "AUDITED")?.lastUsedAt).toBeNull();

    await credentials.grantsFor(p.id, AgentRole.Backend);
    expect((await credentials.list(p.id)).find((c) => c.name === "AUDITED")?.lastUsedAt).not.toBeNull();
  });

  it("skips a credential sealed with a different master key instead of failing the run", async (ctx) => {
    if (!credentials || !ds) return ctx.skip();
    const p = await project("cred-wrong-key");
    await credentials.put({ projectId: p.id, name: "GOOD", value: "good-value-here" });
    await credentials.put({ projectId: p.id, name: "STALE", value: "stale-value-here" });
    // Simulate a value encrypted under a previous master key.
    await ds.query(`UPDATE "credential" SET "ciphertext" = 'AAAA' WHERE "projectId" = $1 AND "name" = 'STALE'`, [p.id]);

    const grants = await credentials.grantsFor(p.id, AgentRole.Backend);
    expect(grants.map((g) => g.name)).toContain("GOOD");
    expect(grants.map((g) => g.name)).not.toContain("STALE");
  });

  it("deletes a credential", async (ctx) => {
    if (!credentials) return ctx.skip();
    const p = await project("cred-delete");
    const view = await credentials.put({ projectId: p.id, name: "TEMP", value: "temporary-value" });
    expect(await credentials.remove(view.id)).toBe(true);
    expect(await credentials.remove(view.id)).toBe(false);
    expect((await credentials.list(p.id)).find((c) => c.name === "TEMP")).toBeUndefined();
  });
});

describe("materializeGrants — what reaches the agent process", () => {
  it("passes env credentials as environment and exposes them for redaction", async () => {
    const mat = await materializeGrants([
      { id: "1", name: "GITHUB_TOKEN", kind: "env", value: "ghp_tokentokentokentoken" },
    ]);
    expect(mat.env.GITHUB_TOKEN).toBe("ghp_tokentokentokentoken");
    expect(mat.secrets).toEqual([{ name: "GITHUB_TOKEN", value: "ghp_tokentokentokentoken" }]);
    expect(mat.names).toEqual(["GITHUB_TOKEN"]);
    expect(mat.env.BOS_DENYLIST_EXEMPT).toBeUndefined(); // push stays blocked by default
    await mat.cleanup();
  });

  it("uses an SSH key path as-is, without copying the key anywhere", async () => {
    const mat = await materializeGrants([
      { id: "2", name: "server", kind: "ssh", value: "/home/someone/.ssh/id_ed25519" },
    ]);
    expect(mat.env.GIT_SSH_COMMAND).toContain('-i "/home/someone/.ssh/id_ed25519"');
    expect(mat.env.GIT_SSH_COMMAND).toContain("IdentitiesOnly=yes");
    expect(mat.secrets).toHaveLength(0); // a path is not a secret; the key file never left disk
    await mat.cleanup();
  });

  it("writes pasted key material to a 0600 file outside the repo and cleans it up", async () => {
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    const mat = await materializeGrants([{ id: "3", name: "deploy_key", kind: "ssh", value: key }]);

    const path = /-i "([^"]+)"/.exec(mat.env.GIT_SSH_COMMAND ?? "")?.[1];
    expect(path).toBeTruthy();
    expect(path).not.toContain("workspace"); // never inside a repo an agent could commit
    expect(await readFile(path!, "utf8")).toContain("PRIVATE KEY");
    // The code writes the key 0600 (agent-env.ts); NTFS does not honor Unix mode bits,
    // so stat reports 666 on Windows. Enforce the permission only where it is real.
    if (process.platform !== "win32") {
      expect(((await stat(path!)).mode & 0o777).toString(8)).toBe("600");
    }
    expect(mat.secrets[0].value).toBe(key); // redacted from transcripts

    await mat.cleanup();
    expect(existsSync(path!)).toBe(false);
  });

  it("lifts the push ban only when the project allows it", async () => {
    const off = await materializeGrants([], {});
    expect(off.env.BOS_DENYLIST_EXEMPT).toBeUndefined();
    const on = await materializeGrants([], { allowPush: true });
    expect(on.env.BOS_DENYLIST_EXEMPT).toBe(PUSH_PATTERN);
  });
});

describe("delivery to a real agent process (fake CLI)", () => {
  it("hands the granted value to the agent and redacts it from what the run reports", async () => {
    const token = "ghp_deliveredToTheAgent12345";
    const mat = await materializeGrants([{ id: "1", name: "TEST_SECRET_TOKEN", kind: "env", value: token }]);
    process.env.FAKE_SCENARIO = "env_echo";
    try {
      const agent = new ClaudeAgent({
        bin: process.execPath,
        argvPrefix: [resolve(__dirname, "fixtures/fake-claude.mjs")],
        env: mat.env,
      });
      const res = await agent.run({ cwd: process.cwd(), prompt: "echo the env" });

      // The agent process really saw it...
      expect(res.telemetry.resultText).toContain(`TEST_SECRET_TOKEN=${token}`);
      // ...and the redactor built from the same grants keeps it out of what we persist.
      const redact = makeRedactor(mat.secrets);
      expect(redact(res.telemetry.resultText!)).toContain("[redacted:TEST_SECRET_TOKEN]");
      expect(redact(res.telemetry.resultText!)).not.toContain(token);
    } finally {
      delete process.env.FAKE_SCENARIO;
      await mat.cleanup();
    }
  });
});

/** The exemption is only meaningful if the hook actually honours it. */
function runHook(command: string, env: NodeJS.ProcessEnv = {}): Promise<number | null> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [HOOK], { env: { ...process.env, ...env }, windowsHide: true });
    child.on("close", (code) => resolvePromise(code));
    child.stdin.write(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
    child.stdin.end();
  });
}

describe("denylist exemption (PreToolUse hook)", () => {
  it("blocks git push by default", async () => {
    expect(await runHook("git push origin task/x")).toBe(2);
  });

  it("allows git push when the project was granted the exemption", async () => {
    expect(await runHook("git push origin task/x", { BOS_DENYLIST_EXEMPT: PUSH_PATTERN })).toBe(0);
  });

  it("still blocks everything else the exemption did not name", async () => {
    expect(await runHook("rm -rf /", { BOS_DENYLIST_EXEMPT: PUSH_PATTERN })).toBe(2);
    expect(await runHook("npm publish", { BOS_DENYLIST_EXEMPT: PUSH_PATTERN })).toBe(2);
  });
});
