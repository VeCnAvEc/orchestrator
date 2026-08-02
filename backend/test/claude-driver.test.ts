import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/**
 * The system prompt travels as a FILE, not as an argv value.
 *
 * It used to be `--append-system-prompt <22kb of role + skills>`, which fit under
 * Windows' 32767-character CreateProcess cap only by luck. The moment a project added
 * its own skills on top of the role's, the planner exceeded it and every run died with
 * `spawn ENAMETOOLONG` before the agent started — a limit that grows with how much
 * instruction an operator writes is not a limit to live near.
 */
describe("driver — the system prompt does not ride in argv", () => {
  it("passes a system prompt far larger than the OS argv cap, by file, and cleans it up", async () => {
    const dump = join(await mkdtemp(join(tmpdir(), "bos-argv-")), "argv.json");
    // Comfortably past 32767: this is roughly a role prompt plus a manifest's worth of
    // skills plus a project's own — i.e. the case that actually broke.
    const systemPrompt = `## Role\n${"x".repeat(60_000)}\n`;

    const res = await run("success", { systemPrompt, env: { FAKE_ARGV_OUT: dump } });
    expect(res.telemetry.outcome).toBe("ok");
    expect(res.notes.join()).not.toMatch(/ENAMETOOLONG/);

    const seen = JSON.parse(await readFile(dump, "utf8")) as {
      argv: string[];
      systemPromptFile: string | null;
      systemPrompt: string | null;
    };
    expect(seen.argv).toContain("--append-system-prompt-file");
    // The text itself must never appear on the command line.
    expect(seen.argv).not.toContain("--append-system-prompt");
    expect(seen.argv.some((a) => a.length > 32_000)).toBe(false);
    // …and the file the CLI was pointed at holds it, byte for byte.
    expect(seen.systemPrompt).toBe(systemPrompt);

    // The run is over; the instructions do not linger in the temp dir.
    expect(existsSync(seen.systemPromptFile!)).toBe(false);
  });

  it("passes no system-prompt flag at all when there is none", async () => {
    const dump = join(await mkdtemp(join(tmpdir(), "bos-argv-")), "argv.json");
    await run("success", { env: { FAKE_ARGV_OUT: dump } });
    const seen = JSON.parse(await readFile(dump, "utf8")) as { argv: string[] };
    expect(seen.argv.join(" ")).not.toContain("--append-system-prompt");
  });
});
