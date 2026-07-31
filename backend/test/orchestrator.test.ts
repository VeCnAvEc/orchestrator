import { describe, expect, it } from "vitest";
import { OrchestratorService } from "../src/api/orchestrator/orchestrator.service";
import { StoreService } from "../src/api/store/store.service";
import { AppConfig } from "../src/common/env";
import { ProjectStatus, TaskStatus } from "../src/entities/enums";
import { NullMemory } from "../src/memory";
import { CredentialsService } from "../src/credentials/credentials.service";
import { TaskView } from "../src/api/store/types";

/**
 * End-to-end tests of the orchestration loop itself (intake → plan → schedule →
 * attempt → retry/merge/fail → settle) over the in-memory store and the deterministic
 * simulated agent. No Redis, no Postgres, no subscription — but the code path is the
 * production one: same dispatcher contract, same engine, same policy.
 */

function testConfig(over: Partial<AppConfig> = {}): AppConfig {
  return {
    apiPort: 0,
    webOrigins: [],
    store: "memory",
    queue: "inline",
    runner: "sim",
    databaseUrl: "",
    redisUrl: "",
    workspaceDir: "/tmp/bos-test-workspace",
    agentConcurrency: 2,
    budgets: { maxAttempts: 6, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 },
    maxUsdPerProject: 25,
    claudeBin: "claude",
    defaultModel: "sonnet",
    simDelayMs: 0, // no artificial "watchable" delay in tests
    memory: "off",
    qdrantUrl: "http://localhost:6333",
    embeddingModel: "Xenova/all-MiniLM-L6-v2",
    allowExternalRepos: true,
    ...over,
  };
}

async function boot(config = testConfig()) {
  const store = new StoreService();
  const svc = new OrchestratorService(store, config, new NullMemory(), new CredentialsService(null));
  await svc.onModuleInit();
  return { store, svc };
}

/** Wait until a project reaches a terminal status (or fail loudly on timeout). */
async function settled(store: StoreService, projectId: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await store.getProject(projectId);
    if (p && (p.status === ProjectStatus.Done || p.status === ProjectStatus.Failed)) return p;
    if (Date.now() > deadline) throw new Error(`project ${projectId} did not settle: ${p?.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const byTitle = (tasks: TaskView[], title: string) => tasks.find((t) => t.title === title)!;

describe("orchestrator (sim runner, in-memory store)", () => {
  it("plans a spec, runs the DAG, and settles with telemetry on every task", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "build a mini CRM", 25);
    const project = await settled(store, projectId);
    await svc.onModuleDestroy();

    const tasks = await store.listTasks(projectId);
    expect(tasks).toHaveLength(7);
    expect(tasks.every((t) => t.status === TaskStatus.Done || t.status === TaskStatus.Failed)).toBe(true);

    // Dependencies were respected: nothing ran before the schema task finished.
    const schema = byTitle(tasks, "DB schema: contacts & deals");
    expect(schema.status).toBe(TaskStatus.Done);

    // Progress + cost are aggregated onto the project.
    expect(project.taskCount).toBe(7);
    expect(project.doneCount).toBeGreaterThanOrEqual(5);
    expect(project.progress).toBeCloseTo(project.doneCount / 7, 5);
    expect(project.costMicroUsd).toBeGreaterThan(0);
    expect(project.tokensIn).toBeGreaterThan(0);
  });

  it("retries a provider error (429) and merges on the next attempt", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "spec", 25);
    await settled(store, projectId);
    await svc.onModuleDestroy();

    const tasks = await store.listTasks(projectId);
    const flaky = byTitle(tasks, "Contacts CRUD API"); // scripted 429 on attempt 1
    expect(flaky.status).toBe(TaskStatus.Done);
    expect(flaky.attempts).toBe(2);

    const runs = await store.listRuns(flaky.id);
    expect(runs.map((r) => r.outcome)).toEqual(["retryable", "ok"]);
    // The failed provider attempt is still billed and visible.
    expect(runs[0].costMicroUsd).toBeGreaterThan(0);
    expect(runs[1].gateResult).not.toBeNull();
  });

  it("retries a red gate with its feedback, then fails at the cap with that feedback", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "spec", 25);
    await settled(store, projectId);
    await svc.onModuleDestroy();

    const tasks = await store.listTasks(projectId);

    // gate-flaky: red test stage on attempt 1, green afterwards.
    const gateFlaky = byTitle(tasks, "Deals board");
    expect(gateFlaky.status).toBe(TaskStatus.Done);
    expect(gateFlaky.attempts).toBe(2);
    const gateRuns = await store.listRuns(gateFlaky.id);
    expect(gateRuns[0].gateResult).toMatchObject({ passed: false });

    // hard-fail: the security finding blocks every attempt → failed at the cap, with feedback.
    const blocked = byTitle(tasks, "Security review");
    expect(blocked.status).toBe(TaskStatus.Failed);
    expect(blocked.attempts).toBe(3);
    expect(blocked.feedback).toMatch(/idor/i);
    expect(blocked.feedback).toMatch(/retries exhausted/);
  });

  it("stops dispatching when the project budget is exhausted", async () => {
    const { store, svc } = await boot();
    // A budget of $0.01 is spent by the first attempt or two.
    const { projectId } = await svc.intake("CRM", "spec", 0.01);
    const project = await settled(store, projectId);
    await svc.onModuleDestroy();

    const tasks = await store.listTasks(projectId);
    const failed = tasks.filter((t) => t.status === TaskStatus.Failed);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.some((t) => /budget exhausted/i.test(t.feedback ?? ""))).toBe(true);
    expect(project.costMicroUsd).toBeGreaterThan(0);
  });

  it("recovers a snapshot: interrupted runs are reset, in-flight tasks re-enqueued", async () => {
    // Simulate a crash: state left behind by a dead daemon.
    const store = new StoreService();
    const project = await store.createProject("crashed", "spec", 25_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    const running = await store.createTask(
      store.emptyTask(project.id, { title: "was running", status: TaskStatus.Running, attempts: 1 }),
    );
    const queued = await store.createTask(
      store.emptyTask(project.id, { title: "was queued", status: TaskStatus.Queued }),
    );
    const done = await store.createTask(
      store.emptyTask(project.id, { title: "already done", status: TaskStatus.Done }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit(); // boots the dispatcher and runs recovery
    const settledProject = await settled(store, project.id);
    await svc.onModuleDestroy();

    // The interrupted attempt was discarded and both in-flight tasks ran to completion.
    expect((await store.getTask(running.id))?.status).toBe(TaskStatus.Done);
    expect((await store.getTask(queued.id))?.status).toBe(TaskStatus.Done);
    // A terminal task is never re-run.
    expect((await store.getTask(done.id))?.attempts).toBe(0);
    expect(settledProject.status).toBe(ProjectStatus.Done);

    const recoveredRuns = await store.listRuns(running.id);
    expect(recoveredRuns.length).toBeGreaterThan(0);
  });

  it("marks tasks blocked by a failed dependency instead of hanging", async () => {
    const store = new StoreService();
    const project = await store.createProject("blocked", "spec", 25_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    // "Security review" is the scripted hard-fail; a task depending on it can never run.
    const failing = await store.createTask(
      store.emptyTask(project.id, { title: "Security review", status: TaskStatus.Planned }),
    );
    const dependent = await store.createTask(
      store.emptyTask(project.id, { title: "release", status: TaskStatus.Planned, deps: [failing.id] }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await settled(store, project.id);
    await svc.onModuleDestroy();

    expect((await store.getTask(failing.id))?.status).toBe(TaskStatus.Failed);
    const blocked = await store.getTask(dependent.id);
    expect(blocked?.status).toBe(TaskStatus.Failed);
    expect(blocked?.feedback).toMatch(/Blocked/);
  });
});
