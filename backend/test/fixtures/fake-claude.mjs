#!/usr/bin/env node
/**
 * Fake `claude` CLI for driver tests — emits canned stream-json matching the real
 * CLI 2.1.220 shape, chosen by FAKE_SCENARIO. Deterministic, spends no subscription.
 * Reads and discards stdin (the prompt) so the driver can write to it safely.
 */
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("error", () => {});

// Optional: record how we were invoked, so a test can assert what reached the CLI —
// including the system prompt, which arrives as a file path rather than an argv value.
if (process.env.FAKE_ARGV_OUT) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const i = process.argv.indexOf("--append-system-prompt-file");
  const file = i >= 0 ? process.argv[i + 1] : null;
  writeFileSync(
    process.env.FAKE_ARGV_OUT,
    JSON.stringify({
      argv: process.argv.slice(2),
      systemPromptFile: file,
      systemPrompt: file ? readFileSync(file, "utf8") : null,
    }),
  );
}

const scenario = process.env.FAKE_SCENARIO || "success";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

out({ type: "system", subtype: "init", session_id: "sess-fake", model: "claude-sonnet", apiKeySource: "none" });

const baseUsage = {
  input_tokens: 100,
  output_tokens: 50,
  cache_creation_input_tokens: 10,
  cache_read_input_tokens: 200,
};

const resultBase = {
  type: "result",
  session_id: "sess-fake",
  usage: baseUsage,
  num_turns: 2,
  duration_ms: 1500,
  total_cost_usd: 0.0123,
  modelUsage: {
    "claude-sonnet": { costUSD: 0.0123, inputTokens: 100, outputTokens: 50 },
  },
  permission_denials: [],
  api_error_status: null,
  terminal_reason: "completed",
};

function finish(code) {
  process.stdout.end(() => process.exit(code));
}

/** Scenarios below act on the cwd like a real coding agent would (worktree tests). */
async function writeFile(name, content) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(name, content, "utf8");
}
function git(args) {
  return new Promise((resolve) => {
    import("node:child_process").then(({ spawn }) => {
      const c = spawn("git", args, { cwd: process.cwd() });
      c.on("close", (code) => resolve(code));
      c.on("error", () => resolve(null));
    });
  });
}

switch (scenario) {
  case "success":
    out({ type: "assistant", message: { usage: baseUsage } });
    out({ ...resultBase, subtype: "success", is_error: false, result: "done" });
    finish(0);
    break;

  case "max_turns":
    out({
      ...resultBase,
      subtype: "error_max_turns",
      is_error: true,
      terminal_reason: "max_turns",
      total_cost_usd: 0.02,
      result: "hit max turns",
    });
    finish(0);
    break;

  case "api_429":
    out({
      ...resultBase,
      subtype: "error_during_execution",
      is_error: true,
      api_error_status: 429,
      total_cost_usd: 0.001,
    });
    finish(0);
    break;

  case "rate_limit":
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
    out({ ...resultBase, subtype: "success", is_error: false, result: "ok but throttled" });
    finish(0);
    break;

  case "crash":
    // No result event; non-zero exit — simulates a provider/transport crash.
    finish(1);
    break;

  case "hang":
    // Never emits a result; the driver's timeout must kill it.
    setInterval(() => {}, 1000);
    break;

  // Writes a file in the worktree AND commits it — the shape the gate accepts.
  case "code":
    out({ type: "assistant", message: { usage: baseUsage, content: [{ type: "tool_use", name: "Write" }] } });
    await writeFile(process.env.FAKE_FILE || "feature.txt", "implemented by the fake agent\n");
    await git(["add", "-A"]);
    await git(["commit", "-m", "feat: fake agent implementation"]);
    out({ ...resultBase, subtype: "success", is_error: false, result: "implemented and committed" });
    finish(0);
    break;

  // Does the work but leaves it uncommitted — the gate's commit stage must catch it.
  case "no_commit":
    await writeFile(process.env.FAKE_FILE || "feature.txt", "uncommitted work\n");
    out({ ...resultBase, subtype: "success", is_error: false, result: "wrote the file" });
    finish(0);
    break;

  // Planner output: a small DAG in the contract the planner parser expects.
  case "plan":
    out({
      ...resultBase,
      subtype: "success",
      is_error: false,
      result:
        "```json\n" +
        JSON.stringify({
          tasks: [
            { key: "api", title: "API", description: "build the API", acceptance: "tests pass", role: "backend", deps: [] },
            { key: "ui", title: "UI", description: "build the UI", acceptance: "renders", role: "frontend", deps: ["api"] },
          ],
        }) +
        "\n```",
    });
    finish(0);
    break;

  // Delta planner output: a change proposal plus the tasks that implement it.
  case "plan_delta":
    out({
      ...resultBase,
      subtype: "success",
      is_error: false,
      result:
        "```json\n" +
        JSON.stringify({
          proposal:
            "# Add a --verbose flag\n\n## Changes\n- `src/cli.js`: parse `--verbose`.\n\n## Untouched\n- The parser and its tests.\n\n## Rollback\nRevert the merge commit.",
          tasks: [
            {
              key: "flag",
              title: "Parse --verbose in the CLI",
              description: "Extend the existing arg parsing; do not restructure it.",
              acceptance: "existing tests still pass; --verbose prints extra output",
              role: "backend",
              deps: [],
            },
          ],
        }) +
        "\n```",
    });
    finish(0);
    break;

  // Reports back whatever the orchestrator put in the agent's environment — used to
  // prove that a granted credential actually reaches the agent process.
  case "env_echo":
    out({
      ...resultBase,
      subtype: "success",
      is_error: false,
      result: `TEST_SECRET_TOKEN=${process.env.TEST_SECRET_TOKEN ?? ""} GIT_SSH_COMMAND=${process.env.GIT_SSH_COMMAND ?? ""}`,
    });
    finish(0);
    break;

  // Commits partial work and is then cut off at the turn limit — the case that used to
  // throw the work away and make the retry redo (and re-pay for) all of it.
  case "cut_off":
    await writeFile("step1.txt", "partial work\n");
    await git(["add", "-A"]);
    await git(["commit", "-m", "wip: first half"]);
    out({
      ...resultBase,
      subtype: "error_max_turns",
      is_error: true,
      terminal_reason: "max_turns",
      result: "ran out of turns halfway",
    });
    finish(0);
    break;

  default:
    finish(0);
}
