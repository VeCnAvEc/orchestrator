import { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Event, Project, Run, Task } from "../src/entities";
import { InitialSchema1730000000000 } from "../src/migrations/1730000000000-InitialSchema";
import { TypeOrmStore } from "../src/api/store/typeorm-store";
import { TaskStatus } from "../src/entities/enums";
import { loadConfig } from "../src/common/env";

/**
 * Integration tests against a REAL Postgres (`docker compose -f infra/docker-compose.yml
 * up -d`). They cover what pg-mem cannot: the migration applying to a real server, and
 * bigint money arithmetic in the transactional budget counter (pg-mem concatenates
 * strings instead of adding them).
 *
 * With no database reachable every test skips itself, so `npm test` still runs green on
 * a machine with nothing booted.
 */
const config = loadConfig();

let ds: DataSource | null = null;
let store: TypeOrmStore | null = null;
/** Rows created here are deleted again — the dev database is not a test fixture. */
const created: string[] = [];

async function project(name: string, budgetMicroUsd: number) {
  const p = await store!.createProject(name, "spec", budgetMicroUsd);
  created.push(p.id);
  return p;
}

beforeAll(async () => {
  const candidate = new DataSource({
    type: "postgres",
    url: config.databaseUrl,
    entities: [Project, Task, Run, Event],
    migrations: [InitialSchema1730000000000],
    migrationsRun: true,
    synchronize: false,
    logging: false,
    connectTimeoutMS: 2000,
  });
  try {
    await candidate.initialize();
    ds = candidate;
    store = new TypeOrmStore(candidate);
  } catch {
    ds = null; // nothing booted — the tests below skip
  }
});

afterAll(async () => {
  if (ds?.isInitialized) {
    for (const id of created) {
      await ds.query(`DELETE FROM "project" WHERE id = $1`, [id]).catch(() => undefined);
    }
    await ds.destroy();
  }
});

describe("TypeOrmStore against a real Postgres", () => {
  it("applies the migration and round-trips a project through the schema", async (ctx) => {
    if (!ds || !store) return ctx.skip();
    const applied = (await ds.query(`SELECT name FROM migrations ORDER BY id`)) as Array<{ name: string }>;
    expect(applied.map((m) => m.name)).toContain("InitialSchema1730000000000");

    const p = await project("integration", 1_000_000);
    const task = await store.createTask(store.emptyTask(p.id, { title: "t", description: "d" }));
    await store.patchTask(task.id, {
      status: TaskStatus.Done,
      costMicroUsd: 12_345,
      tokensIn: 10,
      tokensOut: 20,
    });

    const reloaded = await store.getProject(p.id);
    expect(reloaded?.progress).toBe(1);
    expect(reloaded?.costMicroUsd).toBe(12_345);
    expect(reloaded?.tokensOut).toBe(20);
  });

  it("increments project spend atomically and reports budget exhaustion", async (ctx) => {
    if (!store) return ctx.skip();
    const p = await project("budget", 1_000_000); // $1 cap

    // Five concurrent increments: every one must land (no lost update), and exactly the
    // one that crosses the cap must see it.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => store!.addSpend(p.id, 200_000)),
    );
    expect(results.map((r) => r.spentMicroUsd).sort((a, b) => a - b)).toEqual([
      200_000, 400_000, 600_000, 800_000, 1_000_000,
    ]);
    expect(results.filter((r) => r.exhausted)).toHaveLength(1);

    const after = await store.addSpend(p.id, 0);
    expect(after.spentMicroUsd).toBe(1_000_000);
    expect(after.exhausted).toBe(true);
  });

  it("treats a zero budget as unlimited", async (ctx) => {
    if (!store) return ctx.skip();
    const p = await project("unlimited", 0);
    const state = await store.addSpend(p.id, 5_000_000);
    expect(state.spentMicroUsd).toBe(5_000_000);
    expect(state.exhausted).toBe(false);
  });
});
