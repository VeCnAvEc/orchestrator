import { describe, expect, it } from "vitest";
import {
  buildTelemetry,
  classify,
  parseLines,
  toMicroUsd,
} from "../src/driver/stream-parser";

const successResult = {
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.0123,
  num_turns: 2,
  duration_ms: 1500,
  session_id: "sess-1",
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_creation_input_tokens: 10,
    cache_read_input_tokens: 200,
  },
  modelUsage: {
    "claude-sonnet": { costUSD: 0.0123, inputTokens: 100, outputTokens: 50 },
  },
  permission_denials: [],
  api_error_status: null,
  terminal_reason: "completed",
  result: "done",
};

function stream(...objs: unknown[]): string {
  return objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
}

describe("parseLines", () => {
  it("skips blank and non-JSON lines", () => {
    const raw = `\n{"type":"x"}\nnot json\n  \n{"type":"y"}\n`;
    const events = parseLines(raw);
    expect(events.map((e) => e.type)).toEqual(["x", "y"]);
  });
});

describe("buildTelemetry — success", () => {
  it("extracts cost, tokens, turns, model breakdown", () => {
    const { telemetry } = buildTelemetry(stream(successResult), 0);
    expect(telemetry.outcome).toBe("ok");
    expect(telemetry.costUsd).toBeCloseTo(0.0123);
    expect(telemetry.usage.inputTokens).toBe(100);
    expect(telemetry.usage.outputTokens).toBe(50);
    expect(telemetry.numTurns).toBe(2);
    expect(telemetry.sessionId).toBe("sess-1");
    expect(telemetry.modelUsage[0]).toMatchObject({
      model: "claude-sonnet",
      costUsd: 0.0123,
    });
  });
});

describe("classify", () => {
  it("ok on clean success", () => {
    expect(classify(successResult, 0, false)).toBe("ok");
  });
  it("incomplete on max_turns", () => {
    const r = { ...successResult, subtype: "error_max_turns", is_error: true, terminal_reason: "max_turns" };
    expect(classify(r, 0, false)).toBe("incomplete");
  });
  it("retryable on api_error_status 429", () => {
    const r = { ...successResult, subtype: "error_during_execution", is_error: true, api_error_status: 429 };
    expect(classify(r, 0, false)).toBe("retryable");
  });
  it("retryable when a rate_limit_event was seen, even on success subtype", () => {
    expect(classify(successResult, 0, true)).toBe("retryable");
  });
  it("retryable when the process crashed with no result event", () => {
    expect(classify(undefined, 1, false)).toBe("retryable");
  });
});

describe("buildTelemetry — rate limit forces retryable", () => {
  it("flags rateLimited and downgrades outcome", () => {
    const raw = stream(
      { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
      successResult,
    );
    const { telemetry } = buildTelemetry(raw, 0);
    expect(telemetry.rateLimited).toBe(true);
    expect(telemetry.outcome).toBe("retryable");
  });
});

describe("buildTelemetry — no result event", () => {
  it("notes the gap and classifies by exit code", () => {
    const { telemetry, notes } = buildTelemetry(
      stream({ type: "system", subtype: "init" }),
      1,
    );
    expect(telemetry.outcome).toBe("retryable");
    expect(notes.join()).toContain("no result event");
  });
});

describe("toMicroUsd", () => {
  it("converts USD to integer micro-USD", () => {
    expect(toMicroUsd(0.0123)).toBe(12300);
    expect(toMicroUsd(0.068314)).toBe(68314);
  });
});

/**
 * A run killed at the wall-clock cap never emits a result event, and cost lives only there.
 * It used to be recorded as $0.00 — on one real project nine such runs consumed 223M tokens
 * and were, to every budget and metric, free. Under-counting is the dangerous direction: it
 * hides spend and lets a task keep retrying on money nobody can see.
 */
describe("cost when the run was killed before it could report", () => {
  const assistant = (model: string, usage: Record<string, number>) =>
    JSON.stringify({ type: "assistant", message: { model, usage } });

  it("estimates from tokens instead of reporting zero", () => {
    const stream = [
      assistant("claude-sonnet-5", { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 100_000 }),
    ].join("\n");
    const { telemetry, notes } = buildTelemetry(stream, null);

    expect(telemetry.costUsd).toBeGreaterThan(0);
    expect(telemetry.costEstimated).toBe(true);
    // sonnet: 1000 in @ $3/M + 500 out @ $15/M + 100k cache reads @ $0.30/M
    expect(telemetry.costUsd).toBeCloseTo(0.003 + 0.0075 + 0.03, 4);
    expect(notes.join(" ")).toMatch(/cost estimated from tokens/);
  });

  it("prices by the model the stream actually names", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0 };
    const sonnet = buildTelemetry(assistant("claude-sonnet-5", usage), null).telemetry.costUsd;
    const opus = buildTelemetry(assistant("claude-opus-5", usage), null).telemetry.costUsd;
    const haiku = buildTelemetry(assistant("claude-haiku-4-5", usage), null).telemetry.costUsd;
    expect(haiku).toBeLessThan(sonnet);
    expect(sonnet).toBeLessThan(opus);
  });

  it("never overrides a real cost when the result event did arrive", () => {
    const stream = [
      assistant("claude-sonnet-5", { input_tokens: 5_000_000, output_tokens: 1_000_000 }),
      JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.42, num_turns: 3 }),
    ].join("\n");
    const { telemetry } = buildTelemetry(stream, 0);
    expect(telemetry.costUsd).toBe(0.42);
    expect(telemetry.costEstimated).toBeFalsy();
  });

  it("stays at zero when nothing was consumed", () => {
    const { telemetry } = buildTelemetry("", null);
    expect(telemetry.costUsd).toBe(0);
    expect(telemetry.costEstimated).toBeFalsy();
  });
});
