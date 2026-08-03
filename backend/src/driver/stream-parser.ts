/**
 * Parser for the `claude` CLI `--output-format stream-json --verbose` stream.
 *
 * The CLI emits newline-delimited JSON. The events we care about:
 *  - {type:"system", subtype:"init", ...}          session start
 *  - {type:"rate_limit_event", rate_limit_info:{status}}   provider throttle signal
 *  - {type:"assistant", message:{usage}}           incremental token usage
 *  - {type:"result", subtype:"success"|..., total_cost_usd, usage, num_turns,
 *      duration_ms, is_error, modelUsage, permission_denials, api_error_status,
 *      terminal_reason, result}                     the FINAL, authoritative event
 *
 * We key telemetry off the `result` event and classify the outcome. Everything is
 * defensive: missing fields degrade gracefully rather than throw.
 */
import {
  EMPTY_USAGE,
  ModelUsage,
  Outcome,
  RunTelemetry,
  RunUsage,
  StreamEvent,
} from "./types";

/** HTTP statuses we treat as transient/retryable when surfaced by the provider. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);

/** Parse a raw stdout blob into structured events (skips blank / non-JSON lines). */
export function parseLines(stdout: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as StreamEvent);
    } catch {
      // Non-JSON noise (some CLI diagnostics) — ignore, not fatal.
    }
  }
  return events;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function readUsage(u: unknown): RunUsage {
  if (!u || typeof u !== "object") return { ...EMPTY_USAGE };
  const o = u as Record<string, unknown>;
  return {
    inputTokens: num(o.input_tokens),
    outputTokens: num(o.output_tokens),
    cacheCreationInputTokens: num(o.cache_creation_input_tokens),
    cacheReadInputTokens: num(o.cache_read_input_tokens),
  };
}

/**
 * List prices in USD per MILLION tokens, used ONLY to estimate what a run cost when it was
 * killed before emitting its result event. Deliberately coarse: this never overrides a real
 * `total_cost_usd`, and an estimate that is roughly right is worth far more than a zero that
 * is confidently wrong. Cache reads are the bulk of the volume and the cheapest line, which
 * is why they are counted separately rather than folded into input.
 */
const PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  opus: { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  sonnet: { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  haiku: { in: 1, out: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

const tokensSpent = (u: RunUsage): number =>
  u.inputTokens + u.outputTokens + u.cacheCreationInputTokens + u.cacheReadInputTokens;

/** The model family named in the stream, so the estimate uses the right price row. */
function familyOf(events: StreamEvent[]): keyof typeof PRICES {
  for (const e of events) {
    const model = String((e.message as { model?: unknown } | undefined)?.model ?? e.model ?? "");
    if (/opus/i.test(model)) return "opus";
    if (/haiku/i.test(model)) return "haiku";
    if (/sonnet|fable/i.test(model)) return "sonnet";
  }
  return "sonnet"; // the default model; the middle of the range, so the error is bounded
}

function estimateCostUsd(u: RunUsage, events: StreamEvent[]): number {
  const p = PRICES[familyOf(events)];
  return (
    (u.inputTokens * p.in +
      u.outputTokens * p.out +
      u.cacheReadInputTokens * p.cacheRead +
      u.cacheCreationInputTokens * p.cacheWrite) /
    1_000_000
  );
}

function readModelUsage(mu: unknown): ModelUsage[] {
  if (!mu || typeof mu !== "object") return [];
  return Object.entries(mu as Record<string, Record<string, unknown>>).map(
    ([model, v]) => ({
      model,
      costUsd: num(v.costUSD),
      inputTokens: num(v.inputTokens),
      outputTokens: num(v.outputTokens),
    }),
  );
}

/**
 * Classify the outcome from the final result event + process exit code.
 * `sawRateLimit` = a mid-stream rate_limit_event reported a non-"allowed" status.
 */
export function classify(
  result: StreamEvent | undefined,
  exitCode: number | null,
  sawRateLimit: boolean,
): Outcome {
  // No result event at all → the process died before finishing.
  if (!result) {
    if (sawRateLimit) return "retryable";
    // Non-zero exit with no result: treat as transient crash (attempts cap bounds it).
    return exitCode === 0 ? "fatal" : "retryable";
  }

  const apiStatus =
    typeof result.api_error_status === "number"
      ? (result.api_error_status as number)
      : null;
  if (apiStatus !== null && RETRYABLE_STATUS.has(apiStatus)) return "retryable";
  if (sawRateLimit) return "retryable";

  const subtype = String(result.subtype ?? "");
  const isError = result.is_error === true;

  if (subtype === "success" && !isError) return "ok";

  // Budget/turns exhaustion: not a provider fault — retry WITH feedback, capped by attempts.
  if (subtype.includes("max_turns") || result.terminal_reason === "max_turns") {
    return "incomplete";
  }
  if (subtype.includes("during_execution")) return "retryable";

  // Anything else that flagged an error and isn't classified above → escalate.
  return isError ? "fatal" : "ok";
}

/** Build normalized telemetry from a stdout blob + process exit code. */
export function buildTelemetry(
  stdout: string,
  exitCode: number | null,
): { telemetry: RunTelemetry; notes: string[] } {
  const events = parseLines(stdout);
  const notes: string[] = [];

  const result = [...events].reverse().find((e) => e.type === "result");
  const sawRateLimit = events.some(
    (e) =>
      e.type === "rate_limit_event" &&
      (e.rate_limit_info as { status?: string } | undefined)?.status !==
        "allowed" &&
      (e.rate_limit_info as { status?: string } | undefined)?.status !==
        undefined,
  );

  if (!result) notes.push("no result event in stream");

  const outcome = classify(result, exitCode, sawRateLimit);

  // Prefer the result event's usage; fall back to summing assistant messages.
  let usage = readUsage(result?.usage);
  if (!result?.usage) {
    for (const e of events) {
      if (e.type === "assistant") {
        const u = readUsage((e.message as { usage?: unknown } | undefined)?.usage);
        usage = {
          inputTokens: usage.inputTokens + u.inputTokens,
          outputTokens: usage.outputTokens + u.outputTokens,
          cacheCreationInputTokens:
            usage.cacheCreationInputTokens + u.cacheCreationInputTokens,
          cacheReadInputTokens:
            usage.cacheReadInputTokens + u.cacheReadInputTokens,
        };
      }
    }
    if (result) notes.push("usage summed from assistant messages (no result.usage)");
  }

  // Cost lives ONLY in the result event. A run killed at the wall-clock cap never emits
  // one, so it used to be recorded as $0.00 — on one project nine such runs consumed
  // 223M tokens and were, as far as every budget and metric could tell, free. Under-
  // counting is the dangerous direction: it hides spend and lets a task keep retrying.
  // So when the result is missing but tokens were burned, the cost is ESTIMATED from
  // list prices and marked as such — wrong-but-labelled beats silently zero.
  let costUsd = num(result?.total_cost_usd);
  let costEstimated = false;
  if (!result && tokensSpent(usage) > 0) {
    costUsd = estimateCostUsd(usage, events);
    costEstimated = true;
    notes.push(`cost estimated from tokens (no result event): ~$${costUsd.toFixed(4)}`);
  }

  const telemetry: RunTelemetry = {
    outcome,
    isError: result?.is_error === true,
    subtype: result?.subtype as string | undefined,
    terminalReason: result?.terminal_reason as string | undefined,
    apiErrorStatus:
      typeof result?.api_error_status === "number"
        ? (result.api_error_status as number)
        : null,
    costUsd,
    costEstimated,
    usage,
    modelUsage: readModelUsage(result?.modelUsage),
    numTurns: num(result?.num_turns),
    durationMs: num(result?.duration_ms),
    sessionId: result?.session_id as string | undefined,
    resultText: result?.result as string | undefined,
    permissionDenials: Array.isArray(result?.permission_denials)
      ? (result.permission_denials as unknown[])
      : [],
    rateLimited: sawRateLimit,
    raw: result as Record<string, unknown> | undefined,
  };

  return { telemetry, notes };
}

/** Convert USD (float from the CLI) to integer micro-USD for storage. */
export function toMicroUsd(usd: number): number {
  return Math.round(usd * 1_000_000);
}
