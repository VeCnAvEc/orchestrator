import { describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE, Outcome, RunResult, RunTelemetry } from "../src/driver/types";
import { Worktree } from "../src/driver/worktree";
import { GateResult } from "../src/engine/gate";
import { escalationContract, parseHumanRequest, plannedHumanRequest } from "../src/engine/human";
import { parsePlan } from "../src/engine/planner";
import { AgentPort, GatePort, WorktreePort } from "../src/engine/ports";
import { executeTask } from "../src/engine/supervisor";
import { Budgets } from "../src/engine/types";
import { OrchestratorService, renderHumanRequest } from "../src/api/orchestrator/orchestrator.service";
import { StoreService } from "../src/api/store/store.service";
import { CredentialsService } from "../src/credentials/credentials.service";
import { AppConfig } from "../src/common/env";
import { AgentRole, ProjectStatus, TaskStatus } from "../src/entities/enums";
import { NullMemory } from "../src/memory";

/**
 * The human-required lane (#14): work an agent physically cannot do — a bot token,
 * developer access, an app review — is parked for the operator instead of failing or
 * looping, and resumes once the human hands back what it needed.
 */

const ESCALATION = `I set up the webhook handler and committed it, but the bot itself has to be
created by a person.

\`\`\`needs-human
{ "what": "create a Telegram bot and get its token",
  "url": "https://t.me/BotFather",
  "credential": "TELEGRAM_BOT_TOKEN",
  "instructions": "1. Open @BotFather\\n2. /newbot\\n3. paste the token back here" }
\`\`\``;

describe("parsing an agent's escalation", () => {
  it("reads what, where and what to paste back out of the fenced block", () => {
    const req = parseHumanRequest(ESCALATION);
    expect(req).not.toBeNull();
    expect(req!.what).toBe("create a Telegram bot and get its token");
    expect(req!.url).toBe("https://t.me/BotFather");
    expect(req!.credentialName).toBe("TELEGRAM_BOT_TOKEN");
    expect(req!.instructions).toContain("/newbot");
    expect(req!.raisedBy).toBe("agent");
  });

  it("accepts the underscore spelling of the fence", () => {
    expect(parseHumanRequest('```needs_human\n{"what":"verify the domain"}\n```')?.what).toBe(
      "verify the domain",
    );
  });

  it("parks nothing by accident: prose, malformed JSON and a missing 'what' are all ignored", () => {
    // An agent merely TALKING about credentials must never park its own task.
    expect(parseHumanRequest("I need a FACEBOOK_APP_TOKEN to continue, needs-human really")).toBeNull();
    expect(parseHumanRequest("```needs-human\n{oops not json}\n```")).toBeNull();
    expect(parseHumanRequest('```needs-human\n{"url":"https://x.dev"}\n```')).toBeNull();
    expect(parseHumanRequest(undefined)).toBeNull();
  });

  it("tells every agent the protocol, with the fence it actually parses", () => {
    const contract = escalationContract();
    expect(contract).toContain("```needs-human");
    // The contract's own example must be a block this parser accepts.
    const example = contract.slice(contract.indexOf("```needs-human"));
    expect(parseHumanRequest(example.replace(/one line — the thing only a human can do/, "get a token"))).not.toBeNull();
  });
});

describe("the planner can flag a task as human-required", () => {
  it("carries the human block onto the planned task", () => {
    const plan = parsePlan(
      JSON.stringify({
        tasks: [
          {
            key: "bot",
            title: "Obtain the bot token",
            description: "",
            acceptance: "token stored",
            role: "backend",
            deps: [],
            complexity: 1,
            priority: 1,
            human: { what: "create the bot", url: "https://t.me/BotFather", credential: "TG_TOKEN" },
          },
          { key: "wire", title: "Wire the webhook", description: "", acceptance: "", role: "backend", deps: ["bot"], complexity: 3, priority: 2 },
        ],
      }),
    );
    expect(plan.tasks[0].humanRequest?.credentialName).toBe("TG_TOKEN");
    expect(plan.tasks[0].humanRequest?.raisedBy).toBe("planner");
    expect(plan.tasks[1].humanRequest).toBeUndefined();
  });

  it("ignores a human block that says nothing actionable", () => {
    expect(plannedHumanRequest({ url: "https://x.dev" })).toBeNull();
    expect(plannedHumanRequest(null)).toBeNull();
  });
});

// ── the supervisor keeps the work when an agent escalates ───

const budgets: Budgets = { maxAttempts: 3, maxTurns: 40, maxUsdPerTask: 2, maxMinutesPerRun: 20 };

function telemetry(outcome: Outcome, resultText: string): RunTelemetry {
  return {
    outcome,
    isError: outcome !== "ok",
    apiErrorStatus: null,
    costUsd: 0.01,
    usage: { ...EMPTY_USAGE },
    modelUsage: [],
    numTurns: 3,
    durationMs: 1000,
    permissionDenials: [],
    rateLimited: false,
    resultText,
  };
}

const agentSaying = (text: string, outcome: Outcome = "ok"): AgentPort => ({
  async run(): Promise<RunResult> {
    return { telemetry: telemetry(outcome, text), exitCode: 0, notes: [] };
  },
});

const gateReturning = (passed: boolean): GatePort => ({
  async run(): Promise<GateResult> {
    return {
      passed,
      stages: [{ name: "test", passed, exitCode: passed ? 0 : 1, durationMs: 5, output: passed ? "ok" : "red" }],
      feedback: passed ? "" : "Gate failed",
    };
  },
});

class FakeWorktree implements WorktreePort {
  merged: string[] = [];
  destroyed: string[] = [];
  discarded: string[] = [];
  async create(taskId: string): Promise<Worktree> {
    return { taskId, branch: `task/${taskId}`, path: `/tmp/wt/${taskId}`, base: "main" };
  }
  async merge(wt: Worktree): Promise<void> {
    this.merged.push(wt.taskId);
  }
  async destroy(wt: Worktree): Promise<void> {
    this.destroyed.push(wt.taskId);
  }
  async discard(wt: Worktree): Promise<void> {
    this.discarded.push(wt.taskId);
  }
}

const exec = (agent: AgentPort, gate: GatePort, wt: FakeWorktree) =>
  executeTask({
    task: { id: "t1", role: "backend", priorAttempts: 0 },
    prompt: "do it",
    model: "sonnet",
    budgets,
    taskSpentUsd: 0,
    projectSpentUsd: 0,
    projectBudgetUsd: 25,
    ports: { agent, gate, worktree: wt },
  });

describe("executeTask on an escalation", () => {
  it("reports the request and KEEPS the branch — the partial work waits for the human", async () => {
    const wt = new FakeWorktree();
    const res = await exec(agentSaying(ESCALATION), gateReturning(false), wt);

    expect(res.humanRequest?.credentialName).toBe("TELEGRAM_BOT_TOKEN");
    expect(res.merged).toBe(false);
    expect(res.preserved).toBe(true);
    // Kept, not deleted: the resume must not pay for the same work twice.
    expect(wt.discarded).toEqual(["t1"]);
    expect(wt.destroyed).toEqual([]);
  });

  it("does not hijack a green run that merely mentioned the block", async () => {
    const wt = new FakeWorktree();
    const res = await exec(agentSaying(ESCALATION), gateReturning(true), wt);
    expect(res.merged).toBe(true);
    expect(res.humanRequest).toBeNull();
  });

  it("leaves ordinary failures alone", async () => {
    const wt = new FakeWorktree();
    const res = await exec(agentSaying("could not get the tests green"), gateReturning(false), wt);
    expect(res.humanRequest).toBeNull();
    expect(res.preserved).toBe(false);
    expect(wt.destroyed).toEqual(["t1"]);
  });
});

// ── the operator clears the lane ────────────────────────────

function testConfig(): AppConfig {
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
    simDelayMs: 0,
    memory: "off",
    qdrantUrl: "",
    embeddingModel: "",
    allowExternalRepos: true,
    gateScope: "diff",
  };
}

/** A project with one parked task and one task that depends on it. */
async function parkedProject(store: StoreService) {
  const project = await store.createProject("Social app", "spec", 25_000_000);
  const parked = await store.createTask(
    store.emptyTask(project.id, {
      title: "Obtain the bot token",
      role: AgentRole.Backend,
      status: TaskStatus.NeedsHuman,
      humanRequest: {
        what: "create a Telegram bot and get its token",
        url: "https://t.me/BotFather",
        credentialName: "TELEGRAM_BOT_TOKEN",
        raisedBy: "agent",
        raisedAt: new Date().toISOString(),
      },
    }),
  );
  const dependent = await store.createTask(
    store.emptyTask(project.id, { title: "Wire the webhook", role: AgentRole.Backend, deps: [parked.id] }),
  );
  return { project, parked, dependent };
}

describe("clearing the lane", () => {
  it("puts a parked task back to work and unblocks what it held up", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const { project, parked, dependent } = await parkedProject(store);

    // A dependent of a parked task waits — it is NOT failed the way a blocked-by-failure
    // task is, because nothing has gone wrong.
    expect((await store.getTask(dependent.id))!.status).toBe(TaskStatus.Planned);

    const resolved = await svc.resolveHuman(parked.id, {
      note: "token is in the vault",
      credential: { name: "TELEGRAM_BOT_TOKEN", value: "123:abc" },
    });
    // Read before the run that has already been dispatched overwrites its own feedback.
    const { status: statusAtResolve, humanRequest, feedback } = { ...resolved.task };
    expect(statusAtResolve).not.toBe(TaskStatus.NeedsHuman);
    expect(humanRequest).toBeNull();
    // Credentials need Postgres + a master key; without them the operator is told
    // plainly rather than left with a task stuck in the lane.
    expect(resolved.storedCredential).toBeNull();
    expect(feedback).toContain("NOT stored");

    await svc.drain();

    // Unblocked for real: the task ran, and so did the one that was waiting on it.
    expect((await store.getTask(parked.id))!.status).toBe(TaskStatus.Done);
    expect((await store.getTask(dependent.id))!.status).toBe(TaskStatus.Done);
    expect((await store.getProject(project.id))!.status).toBe(ProjectStatus.Done);

    await svc.onModuleDestroy();
  });

  it("says the project is waiting on you instead of spinning forever", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const { project } = await parkedProject(store);
    // Independent work the agents CAN do — the run continues around the parked task.
    await store.createTask(store.emptyTask(project.id, { title: "Health endpoint", role: AgentRole.Backend }));

    await svc.resume(project.id);
    await svc.drain();

    // The agents did everything they could and then ran out of things to do: that is
    // neither "running" nor "failed".
    expect((await store.getProject(project.id))!.status).toBe(ProjectStatus.NeedsHuman);
    const tasks = await store.listTasks(project.id);
    expect(tasks.find((t) => t.title === "Health endpoint")!.status).toBe(TaskStatus.Done);
    expect(tasks.find((t) => t.title === "Wire the webhook")!.status).toBe(TaskStatus.Planned);
    await svc.onModuleDestroy();
  });

  it("refuses to resolve a task that is not waiting on anyone", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const project = await store.createProject("p", "spec", 25_000_000);
    const task = await store.createTask(store.emptyTask(project.id, { title: "ordinary" }));

    await expect(svc.resolveHuman(task.id)).rejects.toThrow(/not waiting on a human/);
    await svc.onModuleDestroy();
  });

  it("survives 'restart the whole project' — only a human clears the lane", async () => {
    const store = new StoreService();
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), new CredentialsService(null));
    await svc.onModuleInit();
    const { project, parked } = await parkedProject(store);

    await svc.restart(project.id);
    await svc.drain();

    const after = await store.getTask(parked.id);
    expect(after!.status).toBe(TaskStatus.NeedsHuman);
    expect(after!.humanRequest?.credentialName).toBe("TELEGRAM_BOT_TOKEN");
    await svc.onModuleDestroy();
  });
});

describe("what the operator reads", () => {
  it("renders the request as instructions, not as an error", () => {
    const text = renderHumanRequest(
      {
        what: "get developer access",
        url: "https://developers.facebook.com",
        credentialName: "FACEBOOK_APP_TOKEN",
        instructions: "1. Create an app\n2. Request permissions",
        raisedBy: "agent",
        raisedAt: new Date().toISOString(),
      },
      "committed the webhook route, stopped at the token",
    );
    expect(text).toContain("Waiting on you");
    expect(text).toContain("https://developers.facebook.com");
    expect(text).toContain("FACEBOOK_APP_TOKEN");
    expect(text).toContain("Where the agent stopped");
  });
});

/**
 * One external step rarely yields exactly one secret. An exchange key pair is two values;
 * one with a passphrase is three. The planner writes them as a comma-separated list in
 * `credentialName`, and every one of them has to reach the store — a lane that takes one
 * at a time would leave the task half-unblocked between calls, and a single field would
 * store one credential whose NAME is five words, which is useless as an env var.
 */
describe("a human step that produces several credentials", () => {
  it("stores every value handed back, and names them all in the feedback", async () => {
    const store = new StoreService();
    const creds = new CredentialsService(null);
    // Pretend the store works, so the test is about the lane rather than about Postgres.
    const put = vi.spyOn(creds, "put").mockResolvedValue(undefined as never);
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), creds);
    await svc.onModuleInit();
    const { parked } = await parkedProject(store);

    const resolved = await svc.resolveHuman(parked.id, {
      credentials: [
        { name: "BINANCE_TESTNET_API_KEY", value: "bk" },
        { name: "BINANCE_TESTNET_API_SECRET", value: "bs" },
        { name: "OKX_DEMO_API_KEY", value: "ok" },
        { name: "OKX_DEMO_API_SECRET", value: "os" },
        { name: "OKX_DEMO_PASSPHRASE", value: "pp" },
      ],
    });

    expect(resolved.storedCredentials).toEqual([
      "BINANCE_TESTNET_API_KEY",
      "BINANCE_TESTNET_API_SECRET",
      "OKX_DEMO_API_KEY",
      "OKX_DEMO_API_SECRET",
      "OKX_DEMO_PASSPHRASE",
    ]);
    expect(put).toHaveBeenCalledTimes(5);
    // Each is its own credential, under its own name — not one blob.
    expect(put.mock.calls.map((c) => (c[0] as { name: string }).name)).toContain("OKX_DEMO_PASSPHRASE");
    expect(resolved.task.feedback).toContain("OKX_DEMO_PASSPHRASE");
    expect(resolved.task.humanRequest).toBeNull();

    await svc.onModuleDestroy();
  });

  it("keeps the values that worked when one of them cannot be stored", async () => {
    const store = new StoreService();
    const creds = new CredentialsService(null);
    const put = vi
      .spyOn(creds, "put")
      .mockImplementation(async (input: { name: string }) => {
        if (input.name === "SECOND") throw new Error("sealed store unavailable");
        return undefined as never;
      });
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), creds);
    await svc.onModuleInit();
    const { parked } = await parkedProject(store);

    const resolved = await svc.resolveHuman(parked.id, {
      credentials: [
        { name: "FIRST", value: "a" },
        { name: "SECOND", value: "b" },
        { name: "THIRD", value: "c" },
      ],
    });

    // One failure must not discard the other two, and it must be said out loud.
    expect(resolved.storedCredentials).toEqual(["FIRST", "THIRD"]);
    expect(put).toHaveBeenCalledTimes(3);
    expect(resolved.task.feedback).toContain("NOT stored");
    expect(resolved.task.feedback).toContain("SECOND");
    // The task still leaves the lane — the operator did their part.
    expect(resolved.task.status).not.toBe(TaskStatus.NeedsHuman);

    await svc.onModuleDestroy();
  });

  it("ignores blank boxes rather than storing empty credentials", async () => {
    const store = new StoreService();
    const creds = new CredentialsService(null);
    const put = vi.spyOn(creds, "put").mockResolvedValue(undefined as never);
    const svc = new OrchestratorService(store, testConfig(), new NullMemory(), creds);
    await svc.onModuleInit();
    const { parked } = await parkedProject(store);

    const resolved = await svc.resolveHuman(parked.id, {
      credentials: [
        { name: "FILLED", value: "v" },
        { name: "EMPTY", value: "   " },
      ],
    });

    expect(resolved.storedCredentials).toEqual(["FILLED"]);
    expect(put).toHaveBeenCalledTimes(1);

    await svc.onModuleDestroy();
  });
});
