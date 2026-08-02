import { randomUUID } from "node:crypto";
import { newDb } from "pg-mem";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TypeOrmStore } from "../src/api/store/typeorm-store";
import { AgentRole, RunStatus, TaskStatus } from "../src/entities/enums";
import { Event, Project, ProjectSkill, Run, Task } from "../src/entities";

/** Validates the Postgres-backed store against an in-memory Postgres (pg-mem). */
describe("TypeOrmStore (pg-mem)", () => {
  let ds: DataSource;
  let store: TypeOrmStore;

  beforeEach(async () => {
    const db = newDb();
    for (const [name, impl] of [
      ["version", () => "PostgreSQL 16.0 (pg-mem)"],
      ["current_database", () => "bos_test"],
      ["uuid_generate_v4", () => randomUUID()],
      ["gen_random_uuid", () => randomUUID()],
    ] as const) {
      db.public.registerFunction({ name, returns: (name.includes("uuid") ? "uuid" : "text") as never, implementation: impl, impure: true });
    }
    ds = db.adapters.createTypeormDataSource({
      type: "postgres",
      entities: [Project, ProjectSkill, Task, Run, Event],
      synchronize: false,
    }) as DataSource;
    await ds.initialize();
    await ds.synchronize();
    store = new TypeOrmStore(ds);
  });

  afterEach(async () => {
    await ds?.destroy();
  });

  it("persists projects/tasks and aggregates progress + cost", async () => {
    const project = await store.createProject("CRM", "spec", 25_000_000);
    expect(project.status).toBe("planning");

    const t1 = await store.createTask(
      store.emptyTask(project.id, { title: "schema", description: "db", role: AgentRole.Backend }),
    );
    await store.createTask(
      store.emptyTask(project.id, { title: "api", description: "crud", role: AgentRole.Backend }),
    );

    // Complete one task with telemetry.
    await store.patchTask(t1.id, { status: TaskStatus.Done, costMicroUsd: 12_300, tokensIn: 100, tokensOut: 50 });

    const p = await store.getProject(project.id);
    expect(p?.taskCount).toBe(2);
    expect(p?.doneCount).toBe(1);
    expect(p?.progress).toBe(0.5);
    expect(p?.costMicroUsd).toBe(12300);
    expect(p?.tokensIn).toBe(100);
  });

  it("records runs and an ordered event transcript", async () => {
    const project = await store.createProject("P", "s", 0);
    const task = await store.createTask(store.emptyTask(project.id, { title: "t", description: "d" }));

    const run = await store.startRun({
      taskId: task.id,
      attempt: 1,
      role: AgentRole.Backend,
      model: "sonnet",
      outcome: null,
      numTurns: 0,
      durationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      gateResult: null,
    });
    await store.patchRun(run.id, { status: RunStatus.Success, outcome: "ok", costMicroUsd: 999, numTurns: 3 });

    await store.appendEvent(run.id, "system", { subtype: "init" });
    await store.appendEvent(run.id, "result", { subtype: "success" });

    const runs = await store.listRuns(task.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].outcome).toBe("ok");
    expect(runs[0].costMicroUsd).toBe(999);

    const events = await store.listEvents(run.id);
    expect(events.map((e) => e.seq)).toEqual([0, 1]);
    expect(events.map((e) => e.type)).toEqual(["system", "result"]);
  });

  it("emits store events for the gateway", async () => {
    const seen: string[] = [];
    store.on((e) => seen.push(e.kind));
    const project = await store.createProject("P", "s", 0);
    await store.createTask(store.emptyTask(project.id, { title: "t", description: "d" }));
    expect(seen).toContain("project.updated");
    expect(seen).toContain("task.updated");
  });

  it("raises a project's budget (backlog #9)", async () => {
    const project = await store.createProject("P", "s", 10_000_000);
    const raised = await store.patchProject(project.id, { budgetMicroUsd: 60_000_000 });
    expect(raised.budgetMicroUsd).toBe(60_000_000);
  });

  it("deletes a project and all its tasks/runs/events (backlog #5)", async () => {
    const project = await store.createProject("P", "s", 0);
    const task = await store.createTask(store.emptyTask(project.id, { title: "t", description: "d" }));
    const run = await store.startRun({
      taskId: task.id,
      attempt: 1,
      role: AgentRole.Backend,
      model: "sonnet",
      outcome: null,
      numTurns: 0,
      durationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      costMicroUsd: 0,
      gateResult: null,
    });
    await store.appendEvent(run.id, "system", { subtype: "init" });

    await store.deleteProject(project.id);

    expect(await store.getProject(project.id)).toBeUndefined();
    expect(await store.listTasks(project.id)).toHaveLength(0);
    expect(await store.listRuns(task.id)).toHaveLength(0);
    expect(await store.listEvents(run.id)).toHaveLength(0);
  });

  it("stores a project's own skills and replaces the set as one thing", async () => {
    const project = await store.createProject("P", "s", 0);
    expect(await store.listProjectSkills(project.id)).toEqual([]);

    await store.setProjectSkills(project.id, [
      { name: "security", source: "library", content: null, roles: [] },
      { name: "house-style", source: "custom", content: "Tabs, never spaces.", roles: [AgentRole.Frontend] },
    ]);
    const stored = await store.listProjectSkills(project.id);
    expect(stored.map((s) => s.name)).toEqual(["security", "house-style"]);
    // A library skill stores no text — the file stays the source of truth.
    expect(stored[0]).toMatchObject({ source: "library", content: null, roles: [] });
    expect(stored[1]).toMatchObject({ source: "custom", content: "Tabs, never spaces.", roles: ["frontend"] });

    await store.setProjectSkills(project.id, [
      { name: "house-style", source: "custom", content: "Spaces after all.", roles: [] },
    ]);
    const after = await store.listProjectSkills(project.id);
    expect(after.map((s) => s.name)).toEqual(["house-style"]);
    expect(after[0].content).toBe("Spaces after all.");

    // Deleting the project takes its skills with it.
    await store.deleteProject(project.id);
    expect(await store.listProjectSkills(project.id)).toEqual([]);
  });

  // NOTE: the transactional budget (`addSpend`) is verified against a REAL Postgres in
  // test/postgres.integration.test.ts — pg-mem string-concatenates bigint arithmetic
  // ("0" + 500 → "0500"), so it cannot validate money math.
});
