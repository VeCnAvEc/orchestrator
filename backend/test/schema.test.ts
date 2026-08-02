import { randomUUID } from "node:crypto";
import { newDb } from "pg-mem";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentRole,
  Event,
  Project,
  ProjectSkill,
  ProjectStatus,
  Run,
  RunStatus,
  Task,
  TaskStatus,
} from "../src/entities";

/**
 * Schema round-trip against an in-memory Postgres (pg-mem) — validates that the
 * entities map cleanly and relations/cascades work, without needing a live DB.
 * The hand-written migration runs against real Postgres via `npm run migration:run`.
 */
describe("schema — entity round-trip (pg-mem)", () => {
  let ds: DataSource;

  beforeEach(async () => {
    const db = newDb();
    // TypeORM's postgres driver probes the server on connect; pg-mem ships few
    // native functions, so register the ones TypeORM/uuid generation needs.
    db.public.registerFunction({
      name: "version",
      returns: "text" as never,
      implementation: () => "PostgreSQL 16.0 (pg-mem)",
    });
    db.public.registerFunction({
      name: "current_database",
      returns: "text" as never,
      implementation: () => "bos_test",
    });
    db.public.registerFunction({
      name: "uuid_generate_v4",
      returns: "uuid" as never,
      implementation: () => randomUUID(),
      impure: true,
    });
    db.public.registerFunction({
      name: "gen_random_uuid",
      returns: "uuid" as never,
      implementation: () => randomUUID(),
      impure: true,
    });
    ds = db.adapters.createTypeormDataSource({
      type: "postgres",
      entities: [Project, ProjectSkill, Task, Run, Event],
      synchronize: false,
    }) as DataSource;
    await ds.initialize();
    await ds.synchronize();
  });

  afterEach(async () => {
    await ds?.destroy();
  });

  it("persists a project → task → run → event graph", async () => {
    const project = await ds.getRepository(Project).save(
      ds.getRepository(Project).create({
        name: "Demo CRM",
        spec: "Build a tiny CRM",
        status: ProjectStatus.Planning,
      }),
    );

    const task = await ds.getRepository(Task).save(
      ds.getRepository(Task).create({
        projectId: project.id,
        title: "Create contacts table",
        description: "TypeORM entity + migration for contacts",
        role: AgentRole.Backend,
        status: TaskStatus.Queued,
        deps: [],
      }),
    );

    const run = await ds.getRepository(Run).save(
      ds.getRepository(Run).create({
        taskId: task.id,
        attempt: 1,
        role: AgentRole.Backend,
        model: "sonnet",
        status: RunStatus.Success,
        outcome: "ok",
        costMicroUsd: "12300",
        tokensIn: "100",
        tokensOut: "50",
      }),
    );

    await ds.getRepository(Event).save(
      ds.getRepository(Event).create({
        runId: run.id,
        seq: 0,
        type: "result",
        payload: { subtype: "success" },
      }),
    );

    const loaded = await ds.getRepository(Task).findOne({
      where: { id: task.id },
      relations: { runs: true, project: true },
    });
    expect(loaded?.project.name).toBe("Demo CRM");
    expect(loaded?.runs).toHaveLength(1);
    // bigint comes back as string on real pg, number on pg-mem — compare numerically.
    expect(Number(loaded?.runs[0].costMicroUsd)).toBe(12300);
    expect(loaded?.runs[0].outcome).toBe("ok");
  });

  it("cascades deletes from project down to events", async () => {
    const p = await ds.getRepository(Project).save(
      ds.getRepository(Project).create({ name: "P", spec: "s" }),
    );
    const t = await ds.getRepository(Task).save(
      ds.getRepository(Task).create({ projectId: p.id, title: "t", description: "d" }),
    );
    const r = await ds.getRepository(Run).save(
      ds.getRepository(Run).create({ taskId: t.id, attempt: 1, role: AgentRole.Qa }),
    );
    await ds.getRepository(Event).save(
      ds.getRepository(Event).create({ runId: r.id, seq: 0, type: "x", payload: {} }),
    );

    await ds.getRepository(Project).delete({ id: p.id });

    expect(await ds.getRepository(Task).count()).toBe(0);
    expect(await ds.getRepository(Run).count()).toBe(0);
    expect(await ds.getRepository(Event).count()).toBe(0);
  });
});
