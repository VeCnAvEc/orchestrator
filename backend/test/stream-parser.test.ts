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
