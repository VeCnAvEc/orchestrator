import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runAgent } from "../src/driver/claude-driver";
import { StreamEvent } from "../src/driver/types";

const FAKE = resolve(__dirname, "fixtures/fake-claude.mjs");

/** Run the driver against the fake claude binary with a given scenario. */
function run(scenario: string, extra: Partial<Parameters<typeof runAgent>[0]> = {}) {
  return runAgent({
    cwd: process.cwd(),
    prompt: "do the task",
    bin: process.execPath, // node
    argvPrefix: [FAKE], // node fake-claude.mjs ...
    env: { FAKE_SCENARIO: scenario, ANTHROPIC_API_KEY: "sk-should-be-stripped" },
    ...extra,
  });
}

describe("driver — success scenario", () => {
  it("parses telemetry and streams events", async () => {
    const seen: string[] = [];
    const res = await runAgent({
      cwd: process.cwd(),
      prompt: "x",
      bin: process.execPath,
      argvPrefix: [FAKE],
      env: { FAKE_SCENARIO: "success" },
      onEvent: (e: StreamEvent) => seen.push(String(e.type)),
    });
    expect(res.exitCode).toBe(0);
    expect(res.telemetry.outcome).toBe("ok");
    expect(res.telemetry.costUsd).toBeCloseTo(0.0123);
    expect(res.telemetry.usage.inputTokens).toBe(100);
    expect(seen).toContain("system");
    expect(seen).toContain("result");
  });
});

describe("driver — error classification", () => {
  it("max_turns → incomplete", async () => {
    const res = await run("max_turns");
    expect(res.telemetry.outcome).toBe("incomplete");
  });
  it("api 429 → retryable", async () => {
    const res = await run("api_429");
    expect(res.telemetry.outcome).toBe("retryable");
    expect(res.telemetry.apiErrorStatus).toBe(429);
  });
  it("rate limit → retryable", async () => {
    const res = await run("rate_limit");
    expect(res.telemetry.outcome).toBe("retryable");
    expect(res.telemetry.rateLimited).toBe(true);
  });
  it("crash (no result, exit!=0) → retryable", async () => {
    const res = await run("crash");
    expect(res.exitCode).toBe(1);
    expect(res.telemetry.outcome).toBe("retryable");
  });
});

describe("driver — timeout kills a hung run", () => {
  it("marks the run incomplete on timeout", async () => {
    const res = await run("hang", { timeoutMs: 400 });
    expect(res.telemetry.outcome).toBe("incomplete");
    expect(res.telemetry.terminalReason).toBe("timeout");
    expect(res.notes.join()).toContain("timeout");
  });
}, 10_000);

describe("driver — abort signal", () => {
  it("stops a hung run when aborted", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const res = await run("hang", { signal: ac.signal });
    expect(res.telemetry.terminalReason).toBe("aborted");
  });
}, 10_000);
