#!/usr/bin/env node
/**
 * Fake `claude` CLI for driver tests — emits canned stream-json matching the real
 * CLI 2.1.220 shape, chosen by FAKE_SCENARIO. Deterministic, spends no subscription.
 * Reads and discards stdin (the prompt) so the driver can write to it safely.
 */
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("error", () => {});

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

  default:
    finish(0);
}
