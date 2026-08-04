import { describe, expect, it } from "vitest";
import { compactEvent, OrchestratorService } from "../src/api/orchestrator/orchestrator.service";
import { StoreService } from "../src/api/store/store.service";
import { AppConfig } from "../src/common/env";
import { AgentRole, ProjectStatus, TaskStatus } from "../src/entities/enums";
import { NullMemory } from "../src/memory";
import { CredentialsService } from "../src/credentials/credentials.service";
import { computeStats } from "../src/api/projects/stats";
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
    gateScope: "diff",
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

  /**
   * Skills asked for at intake must be on the project BEFORE planning runs — the planner
   * is bound by them too, and it is dispatched (unawaited) from inside intake.
   */
  it("stores the project's skills at intake, before anything is planned", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "build a mini CRM", 25, {
      skills: [
        { name: "security", source: "library", content: null, roles: [] },
        { name: "house-style", source: "custom", content: "Tabs, never spaces.", roles: [AgentRole.Frontend] },
      ],
    });
    // No await on planning in between: the rows are there as soon as intake returns.
    const skills = await store.listProjectSkills(projectId);
    expect(skills.map((s) => s.name)).toEqual(["security", "house-style"]);
    expect(skills[1].roles).toEqual([AgentRole.Frontend]);

    await settled(store, projectId);
    await svc.onModuleDestroy();
    // …and they survive the whole run.
    expect(await store.listProjectSkills(projectId)).toHaveLength(2);
  });

  /**
   * The board labels every card with the model working on it. That label is only worth
   * anything if it is the router's actual decision for that attempt — so the task's own
   * `model` must equal the model recorded on the run that ran it.
   */
  it("stamps the model that ran an attempt onto the task", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "build a mini CRM", 25);
    await settled(store, projectId);
    await svc.onModuleDestroy();

    const tasks = await store.listTasks(projectId);
    const dispatched = tasks.filter((t) => t.attempts > 0);
    expect(dispatched.length).toBeGreaterThan(0);
    for (const t of dispatched) {
      const runs = await store.listRuns(t.id);
      expect(t.model, `task "${t.title}" has no model`).toBeTruthy();
      // The last attempt's model — a fallback swap mid-task must move the label with it.
      expect(t.model).toBe(runs[runs.length - 1]?.model);
    }
    // A task that never ran claims nothing.
    for (const t of tasks.filter((x) => x.attempts === 0)) expect(t.model).toBeNull();
  });
});

describe("stop / resume", () => {
  it("stops a running project, parks its work, and resumes it to completion", async () => {
    // A slow simulation so the project is still running when we stop it.
    const { store, svc } = await boot(testConfig({ simDelayMs: 300, agentConcurrency: 1 }));
    const { projectId } = await svc.intake("CRM", "spec", 25);

    // Wait until the first task is actually running.
    for (let i = 0; i < 200; i++) {
      const tasks = await store.listTasks(projectId);
      if (tasks.some((t) => t.status === TaskStatus.Running)) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    await svc.stop(projectId);
    expect((await store.getProject(projectId))?.status).toBe(ProjectStatus.Paused);

    // Nothing new is dispatched while stopped: after the in-flight attempt lands,
    // the board stops moving.
    await new Promise((r) => setTimeout(r, 800));
    const parked = await store.listTasks(projectId);
    expect(parked.some((t) => t.status === TaskStatus.Queued)).toBe(false);
    const doneWhileStopped = parked.filter((t) => t.status === TaskStatus.Done).length;
    await new Promise((r) => setTimeout(r, 500));
    expect((await store.listTasks(projectId)).filter((t) => t.status === TaskStatus.Done).length).toBe(
      doneWhileStopped,
    );

    await svc.resume(projectId);
    const project = await settled(store, projectId, 40_000);
    await svc.onModuleDestroy();
    expect(project.status).toBe(ProjectStatus.Done);
    expect(project.doneCount).toBeGreaterThan(doneWhileStopped);
  }, 60_000);

  /**
   * `maxAttempts` answers "has this task failed N times on its own merits?". An operator
   * stopping the project is not evidence about the work — and charging it an attempt cost a
   * real task one of its last two chances for being in flight when someone hit stop.
   */
  it("does not consume an attempt from a task it interrupts", async () => {
    const { store, svc } = await boot(testConfig({ simDelayMs: 300, agentConcurrency: 1 }));
    const { projectId } = await svc.intake("CRM", "spec", 25);

    // Aim at the provider-flaky task: its first attempt ends in `retry`, which is the only
    // decision the stop branch can intercept. Stopping a task that is about to merge proves
    // nothing — the merge path is entitled to count its attempt.
    let victim: TaskView | undefined;
    for (let i = 0; i < 400; i++) {
      victim = (await store.listTasks(projectId)).find(
        (t) => t.title === "Contacts CRUD API" && t.status === TaskStatus.Running,
      );
      if (victim) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(victim, "the provider-flaky task never started").toBeDefined();

    await svc.stop(projectId);
    for (let i = 0; i < 200; i++) {
      const t = (await store.listTasks(projectId)).find((x) => x.id === victim!.id)!;
      if (/\[stopped\]/.test(t.feedback ?? "")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const parked = (await store.listTasks(projectId)).find((t) => t.id === victim!.id)!;
    await svc.onModuleDestroy();

    expect(parked.feedback).toMatch(/\[stopped\]/);
    // Parked, not judged: the interrupted attempt is given back.
    expect(parked.attempts).toBe(0);
    // The money it really spent is still on the record.
    expect((await store.listRuns(victim!.id)).length).toBeGreaterThan(0);
  }, 30_000);

  it("resuming a finished project does nothing", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "spec", 25);
    await settled(store, projectId);
    await svc.resume(projectId);
    expect((await store.getProject(projectId))?.status).toBe(ProjectStatus.Done);
    await svc.onModuleDestroy();
  });
});

describe("reviving failed work", () => {
  it("revives a failed task, grants it a fresh allowance, and brings blocked dependents back", async () => {
    const store = new StoreService();
    const project = await store.createProject("revive", "spec", 25_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    // "Security review" is the scripted hard-fail; "release" only fails because of it.
    const failing = await store.createTask(
      store.emptyTask(project.id, { title: "Security review", status: TaskStatus.Planned }),
    );
    const dependent = await store.createTask(
      store.emptyTask(project.id, { title: "release", status: TaskStatus.Planned, deps: [failing.id] }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await settled(store, project.id);

    expect((await store.getTask(failing.id))?.status).toBe(TaskStatus.Failed);
    expect((await store.getTask(dependent.id))?.feedback).toMatch(/Blocked/);
    const spentBefore = (await store.getTask(failing.id))!.costMicroUsd;

    // Revive: attempts start over, the old spend stays on the record, and the extra
    // allowance is what lets the task run again at all.
    await svc.retryTask(failing.id, { moreUsd: 5 });
    const revived = await store.getTask(failing.id);
    expect(revived?.attempts).toBe(0);
    expect(revived?.budgetBoostMicroUsd).toBe(5_000_000);
    expect(revived?.costMicroUsd).toBe(spentBefore); // history is not rewritten
    expect(revived?.feedback).toMatch(/revived by an operator/);
    // The dependent is back in the plan instead of staying failed-by-association.
    expect([TaskStatus.Planned, TaskStatus.Queued, TaskStatus.Running]).toContain(
      (await store.getTask(dependent.id))!.status,
    );

    await settled(store, project.id);
    await svc.onModuleDestroy();
    // It is the scripted hard-fail, so it fails again — but it really did run again.
    expect((await store.getTask(failing.id))?.attempts).toBeGreaterThan(0);
  }, 40_000);

  it("restarts a whole project, keeping the run history", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "spec", 25);
    const first = await settled(store, projectId);
    const runsBefore = (await Promise.all((await store.listTasks(projectId)).map((t) => store.listRuns(t.id)))).flat()
      .length;

    await svc.restart(projectId);
    expect((await store.getProject(projectId))?.status).toBe(ProjectStatus.Running);
    const after = await settled(store, projectId, 40_000);
    await svc.onModuleDestroy();

    const runsAfter = (await Promise.all((await store.listTasks(projectId)).map((t) => store.listRuns(t.id)))).flat()
      .length;
    expect(runsAfter).toBeGreaterThan(runsBefore); // it really ran again
    expect(after.doneCount).toBe(first.doneCount); // deterministic simulation
  }, 60_000);
});

describe("project stats", () => {
  it("reports where the time and the money went, including what produced nothing", async () => {
    const { store, svc } = await boot();
    const { projectId } = await svc.intake("CRM", "spec", 25);
    const project = await settled(store, projectId);
    await svc.onModuleDestroy();

    const stats = await computeStats(store, project);
    expect(stats.tasks.total).toBe(7);
    expect(stats.runs.total).toBeGreaterThan(7); // retries happened
    expect(stats.tasks.retried).toBeGreaterThan(0);
    expect(stats.gate.ran).toBeGreaterThan(0);
    expect(stats.gate.passRate).toBeGreaterThan(0);
    expect(stats.gate.passRate).toBeLessThanOrEqual(1);
    // The scripted 429 and the gate failures cost money without merging anything.
    expect(stats.cost.wastedMicroUsd).toBeGreaterThan(0);
    expect(stats.cost.wastedMicroUsd).toBeLessThan(stats.cost.totalMicroUsd);
    expect(Object.keys(stats.cost.byRole)).toContain("backend");
    expect(Object.keys(stats.cost.byModel).length).toBeGreaterThan(0);
    expect(stats.gate.failedStages).toHaveProperty("build"); // the security hard-fail
    expect(stats.time.agentMs).toBeGreaterThan(0);
  });
});

describe("reviving is scoped to what the revived task actually blocked", () => {
  /**
   * Two independent failures, and a task that waits on both. Reviving one of them must
   * bring back only its own subtree — and must NOT release the task that is still
   * blocked by the other failure, or it would be dispatched straight into that wall.
   */
  it("does not revive work blocked by a different, still-failed task", async () => {
    const store = new StoreService();
    const project = await store.createProject("scoped", "spec", 25_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });

    // Both are the scripted hard-fail, so they fail on their own merits.
    const failA = await store.createTask(store.emptyTask(project.id, { title: "Security review" }));
    const failB = await store.createTask(store.emptyTask(project.id, { title: "Security review" }));
    const afterA = await store.createTask(
      store.emptyTask(project.id, { title: "after A", deps: [failA.id] }),
    );
    const afterBoth = await store.createTask(
      store.emptyTask(project.id, { title: "after both", deps: [failA.id, failB.id] }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await settled(store, project.id);
    for (const id of [failA.id, failB.id, afterA.id, afterBoth.id]) {
      expect((await store.getTask(id))?.status).toBe(TaskStatus.Failed);
    }

    const { revived } = await svc.retryTask(failA.id);
    await svc.stop(project.id); // freeze the board so the assertions see the revive itself

    // A and the task it alone blocked came back...
    expect(revived).toContain(failA.id);
    expect(revived).toContain(afterA.id);
    // ...B and the task waiting on B did not.
    expect(revived).not.toContain(failB.id);
    expect(revived).not.toContain(afterBoth.id);
    expect((await store.getTask(failB.id))?.status).toBe(TaskStatus.Failed);
    expect((await store.getTask(afterBoth.id))?.status).toBe(TaskStatus.Failed);

    // Reviving B too finally releases the task that waited on both.
    const second = await svc.retryTask(failB.id);
    await svc.stop(project.id);
    expect(second.revived).toContain(failB.id);
    expect(second.revived).toContain(afterBoth.id);
    await svc.onModuleDestroy();
  }, 60_000);
});

describe("transcript entries", () => {
  it("records what the agent did, not just that it said something", () => {
    const entry = compactEvent({
      type: "assistant",
      message: {
        model: "claude-sonnet",
        content: [
          { type: "thinking", thinking: "…" },
          { type: "text", text: "Installing the dependencies first." },
          { type: "tool_use", name: "Bash", input: { command: "npm ci --no-audit", description: "install deps" } },
          { type: "tool_use", name: "Write", input: { file_path: "src/app.ts", content: "a\nb\nc" } },
          { type: "tool_use", name: "Grep", input: { pattern: "TODO", path: "src" } },
        ],
      },
    });

    expect(entry.text).toBe("Installing the dependencies first.");
    expect(entry.thinking).toBe(1);
    expect(entry.calls).toEqual([
      { name: "Bash", detail: "npm ci --no-audit" },
      { name: "Write", detail: "src/app.ts (3 lines)" },
      { name: "Grep", detail: "TODO in src" },
    ]);
  });

  it("keeps the answer a tool gave, including failures", () => {
    const ok = compactEvent({
      type: "user",
      message: { content: [{ type: "tool_result", content: "added 412 packages in 9s" }] },
    });
    expect(ok.results).toEqual([{ ok: true, preview: "added 412 packages in 9s" }]);

    const failed = compactEvent({
      type: "user",
      message: {
        content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "ENOENT: no such file" }] }],
      },
    });
    expect(failed.results).toEqual([{ ok: false, preview: "ENOENT: no such file" }]);
  });

  it("describes the session and a throttling notice", () => {
    const init = compactEvent({
      type: "system",
      subtype: "init",
      model: "claude-sonnet",
      cwd: "/tmp/wt",
      tools: ["Read", "Write", "Bash"],
      permissionMode: "bypassPermissions",
    });
    expect(init).toMatchObject({ model: "claude-sonnet", cwd: "/tmp/wt", toolCount: 3, permissionMode: "bypassPermissions" });

    const limited = compactEvent({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
    expect(limited.rateLimit).toBe("rejected");
  });

  it("bounds what it stores — a transcript is persisted for every run", () => {
    const huge = "x".repeat(50_000);
    const entry = compactEvent({
      type: "assistant",
      message: { content: [{ type: "text", text: huge }, { type: "tool_use", name: "Bash", input: { command: huge } }] },
    });
    expect((entry.text as string).length).toBeLessThanOrEqual(2000);
    expect(((entry.calls as Array<{ detail: string }>)[0].detail).length).toBeLessThanOrEqual(301);
  });
});

/**
 * One real failure can black out most of a plan. Thirty-five cards all reading "a
 * prerequisite task failed" tell an operator nothing about which one to fix, so the
 * blocked task names the prerequisite that took it down.
 */
describe("a cascade says what caused it", () => {
  it("names the failed prerequisite in each blocked task", async () => {
    const store = new StoreService();
    const project = await store.createProject("cascade", "spec", 25_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    // "Security review" is the scripted hard-fail in the sim runner.
    const root = await store.createTask(
      store.emptyTask(project.id, { title: "Security review", status: TaskStatus.Planned }),
    );
    const near = await store.createTask(
      store.emptyTask(project.id, { title: "release", status: TaskStatus.Planned, deps: [root.id] }),
    );
    const far = await store.createTask(
      store.emptyTask(project.id, { title: "announce", status: TaskStatus.Planned, deps: [near.id] }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await settled(store, project.id);
    await svc.onModuleDestroy();

    const cause = await store.getTask(root.id);
    const direct = await store.getTask(near.id);
    const downstream = await store.getTask(far.id);

    // The cause carries a real reason, and does NOT read as blocked.
    expect(cause?.status).toBe(TaskStatus.Failed);
    expect(cause?.feedback ?? "").not.toMatch(/^Blocked:/);

    // Its dependent names it, so the board can point at it and link to it.
    expect(direct?.feedback).toMatch(/^Blocked:/);
    expect(direct?.feedback).toContain('"Security review"');

    // And the next layer names the one it actually waited on — not the original cause,
    // which it never depended on directly.
    expect(downstream?.feedback).toMatch(/^Blocked:/);
    expect(downstream?.feedback).toContain('"release"');
  });
});

/**
 * A revive that cannot lift the cap above what the task has already spent buys nothing:
 * the next post-run check sees the same overspend and fails it again. That happened on the
 * arbitrage run — a $4 grant to a task $5.15 over its cap bought one more run, $3.75, and
 * the identical failure.
 */
describe("reviving a task that is already over its cap", () => {
  it("tops the grant up to clear the overspend, and says so", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const project = await store.createProject("over", "spec", 100_000_000);
    // T3's cap is $8; this task has spent $13.15 and already holds a $4 boost (cap $12).
    const task = await store.createTask(
      store.emptyTask(project.id, {
        title: "expensive",
        status: TaskStatus.Failed,
        complexity: 3,
        costMicroUsd: 13_150_000,
        budgetBoostMicroUsd: 4_000_000,
        feedback: "[fail] task budget exhausted",
      }),
    );

    await svc.retryTask(task.id, { moreUsd: 4 });
    const after = await store.getTask(task.id);

    // $4 asked + $1.15 to clear the overspend, on top of the $4 already there.
    const cap = 8 + after!.budgetBoostMicroUsd / 1e6;
    expect(cap).toBeGreaterThan(after!.costMicroUsd / 1e6);
    expect(cap).toBeCloseTo(17.15, 2);
    // The operator is told that part of the grant went to covering the hole.
    expect(after!.feedback).toMatch(/already overspent/);
    await svc.onModuleDestroy();
  });

  it("grants exactly what was asked when the task is within its cap", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const project = await store.createProject("under", "spec", 100_000_000);
    const task = await store.createTask(
      store.emptyTask(project.id, {
        title: "cheap",
        status: TaskStatus.Failed,
        complexity: 3,
        costMicroUsd: 1_000_000,
        feedback: "[fail] gate failed",
      }),
    );

    await svc.retryTask(task.id, { moreUsd: 4 });
    const after = await store.getTask(task.id);
    expect(after!.budgetBoostMicroUsd).toBe(4_000_000);
    expect(after!.feedback).not.toMatch(/already overspent/);
    await svc.onModuleDestroy();
  });
});

/**
 * A run that burned every turn it was given and still did not finish is evidence the task
 * does not fit its tier — and that evidence exists on the FIRST such attempt, not at the end.
 *
 * The pre-existing escalation only fires on the final failure and only when the branch gained
 * commits. Two real tasks slipped through it identically: cut off at the turn ceiling twice,
 * then three near-miss gates, then failed on the attempt count with nothing merged. A task
 * that cannot finish its first pass may legitimately have no commits yet, which is exactly
 * what the commit-based rule cannot see.
 */
describe("a task cut off at the turn ceiling is given a bigger tier", () => {
  it("raises the complexity on the retry, and says why", async () => {
    const store = new StoreService();
    const project = await store.createProject("ceiling", "spec", 100_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    // "max-turns" is the scripted cut-off in the simulated agent.
    const task = await store.createTask(
      store.emptyTask(project.id, { title: "turn-capped", complexity: 2, status: TaskStatus.Planned }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await svc.execOneAttempt(task.id);
    await svc.onModuleDestroy();

    const after = await store.getTask(task.id);
    // At least one bump. The dispatcher may have taken another attempt alongside the direct
    // call, and how many is not what this pins down — that a ceiling cut-off raises the tier
    // at all, on the retry rather than at the end, is.
    expect(after!.complexity).toBeGreaterThan(2);
    expect(after?.feedback).toMatch(/\[escalated\] ran out of turns/);
  });

  it("leaves the tier alone when the gate simply rejected the work", async () => {
    const store = new StoreService();
    const project = await store.createProject("red", "spec", 100_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    // "Deals board" is the scripted red-gate-then-green task: attempt 1 fails the gate.
    const task = await store.createTask(
      store.emptyTask(project.id, { title: "Deals board", complexity: 2, status: TaskStatus.Planned }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await svc.execOneAttempt(task.id);
    await svc.onModuleDestroy();

    const after = await store.getTask(task.id);
    // A red gate is a judgement on the work, not evidence of a wrong tier.
    expect(after?.complexity).toBe(2);
    expect(after?.feedback ?? "").not.toMatch(/escalated/);
  });

  it("does not escalate past the top tier", async () => {
    const store = new StoreService();
    const project = await store.createProject("top", "spec", 100_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    const task = await store.createTask(
      store.emptyTask(project.id, { title: "turn-capped", complexity: 6, status: TaskStatus.Planned }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    await svc.execOneAttempt(task.id);
    await svc.onModuleDestroy();

    expect((await store.getTask(task.id))?.complexity).toBe(6);
  });
});

/**
 * An attempt runs for tens of minutes. An operator raising the tier meanwhile — the exact
 * mitigation this system recommends for a mis-tiered task — used to be silently reverted,
 * because escalation computed the new tier from the snapshot taken at dispatch. Observed on
 * a real run: a manual raise to T4 was overwritten by a bump computed from the stale T2.
 */
describe("an operator's tier change during a run is not overwritten", () => {
  it("escalates from the current tier, not the one the attempt started with", async () => {
    const store = new StoreService();
    const project = await store.createProject("stale", "spec", 100_000_000);
    await store.patchProject(project.id, { status: ProjectStatus.Running });
    const task = await store.createTask(
      store.emptyTask(project.id, { title: "turn-capped", complexity: 2, status: TaskStatus.Planned }),
    );

    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();

    // The operator raises it to T4 while the attempt is in flight.
    const attempt = svc.execOneAttempt(task.id);
    await store.patchTask(task.id, { complexity: 4 });
    await attempt;
    await svc.onModuleDestroy();

    // Escalation must build on T4, never drop back toward the stale T2.
    expect((await store.getTask(task.id))!.complexity).toBeGreaterThanOrEqual(4);
  });
});
