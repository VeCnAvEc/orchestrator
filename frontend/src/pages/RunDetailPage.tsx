import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { duration, tokens, usd } from "../format";
import { useLive } from "../live";
import { HumanRequest, Run, RunEvent } from "../types";
import { RoleBadge, StatusBadge } from "../ui";

export default function RunDetailPage() {
  const { id: projectId, taskId } = useParams<{ id: string; taskId: string }>();
  const live = useLive();

  useEffect(() => {
    if (taskId) live.ensureRuns(taskId);
  }, [taskId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!taskId) return null;
  const task = live.tasks[taskId];
  const runs = Object.values(live.runs)
    .filter((r) => r.taskId === taskId)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <Link to={`/projects/${projectId}`} className="text-xs text-slate-400 hover:text-slate-200">
        ← Board
      </Link>
      {task && (
        <div className="mb-6 mt-2">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold">{task.title}</h1>
            <RoleBadge role={task.role} />
            <StatusBadge status={task.status} />
          </div>
          <p className="mt-2 text-sm text-slate-400">{task.description}</p>
          <p className="mt-1 text-xs text-slate-500">Acceptance: {task.acceptance}</p>
          {task.status === "needs_human" && task.humanRequest && (
            <NeedsYouPanel taskId={task.id} request={task.humanRequest} />
          )}
          {task.feedback && task.status !== "needs_human" && (
            <p
              className={`mt-3 whitespace-pre-wrap rounded-lg p-3 text-xs ${
                task.status === "failed"
                  ? "bg-rose-500/10 text-rose-200"
                  : task.status === "done"
                    ? "bg-emerald-500/10 text-emerald-200"
                    : "bg-amber-500/10 text-amber-200"
              }`}
            >
              <span className="font-semibold">{task.status === "done" ? "How it was done:" : "Feedback:"}</span>{" "}
              {task.feedback}
            </p>
          )}
        </div>
      )}

      <AssistantPanel taskId={taskId} />

      <h2 className="mb-3 text-sm font-medium text-slate-300">
        Prompts · {runs.length} attempt{runs.length === 1 ? "" : "s"}
      </h2>
      <div className="flex flex-col gap-3">
        {runs.map((run) => (
          <RunRow key={run.id} run={run} />
        ))}
        {runs.length === 0 && <p className="text-sm text-slate-500">No runs yet.</p>}
      </div>
    </div>
  );
}

function RunRow({ run }: { run: Run }) {
  const live = useLive();
  const [open, setOpen] = useState(false);
  const events = live.events[run.id] ?? [];

  useEffect(() => {
    if (open) live.ensureEvents(run.id);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const outcomeColor =
    run.outcome === "ok"
      ? "text-emerald-300"
      : run.outcome === "incomplete"
        ? "text-amber-300"
        : run.outcome === "retryable"
          ? "text-orange-300"
          : run.outcome === "fatal"
            ? "text-rose-300"
            : "text-slate-400";

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-3 p-3 text-left"
      >
        <div className="flex items-center gap-3">
          <span className="font-mono text-xs text-slate-500">#{run.attempt}</span>
          <StatusBadge status={run.status === "success" ? "done" : run.status === "failed" ? "failed" : "running"} />
          <span className={`font-mono text-xs ${outcomeColor}`}>{run.outcome ?? "…"}</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">{run.model}</span>
        </div>
        <div className="flex items-center gap-4 font-mono text-[11px] text-slate-400">
          <span>{run.numTurns} turns</span>
          <span>{tokens(run.tokensIn + run.tokensOut)} tok</span>
          <span className="text-emerald-300">{usd(run.costMicroUsd)}</span>
          <span>{duration(run.durationMs)}</span>
        </div>
      </button>

      {open && (
        <div className="border-t border-slate-800 p-3">
          {run.gateResult && (
            <div className="mb-3">
              <p className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Gate</p>
              <div className="flex flex-wrap gap-2">
                {run.gateResult.stages.map((s) => (
                  <span
                    key={s.name}
                    title={s.scope ? `ran narrowed: ${s.scope}` : "ran over the whole repo"}
                    className={`rounded px-2 py-0.5 font-mono text-[11px] ${s.passed ? "bg-emerald-500/15 text-emerald-300" : "bg-rose-500/15 text-rose-300"}`}
                  >
                    {s.passed ? "✓" : "✗"} {s.name}
                    {s.scope && <span className="ml-1 text-slate-400">⚡</span>}
                  </span>
                ))}
              </div>
            </div>
          )}
          <p className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Transcript</p>
          <Transcript events={events} live={run.status === "running"} />
        </div>
      )}
    </div>
  );
}

/**
 * The transcript sticks to the bottom while you are at the bottom, and stops following
 * the moment you scroll up to read something — the behaviour every log viewer needs and
 * few have. A button appears when new lines arrive while you are reading history.
 */
function Transcript({ events, live }: { events: RunEvent[]; live: boolean }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    // 24px of slack: "close enough to the bottom" counts as following.
    setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  // Layout effect so the jump happens before the browser paints the new lines.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [events.length, following]);

  return (
    <div className="relative">
      <div
        ref={boxRef}
        onScroll={onScroll}
        className="max-h-96 overflow-y-auto rounded bg-slate-950 p-2 font-mono text-[11px] leading-relaxed text-slate-400"
      >
        {events.length === 0 && <span className="text-slate-600">loading…</span>}
        {events.map((e) => (
          <EventLine key={e.id} event={e} />
        ))}
      </div>
      {!following && (
        <button
          onClick={() => {
            setFollowing(true);
            const el = boxRef.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
          className="absolute bottom-2 right-3 rounded-full border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-300 shadow hover:border-slate-500"
        >
          ↓ {live ? "follow" : "latest"}
        </button>
      )}
    </div>
  );
}

interface ToolCall {
  name: string;
  detail?: string;
}
interface ToolResult {
  ok: boolean;
  preview?: string;
}

/** One transcript entry, rendered for what it actually is. */
function EventLine({ event }: { event: RunEvent }) {
  const p = event.payload as Record<string, unknown>;
  const calls = (p.calls as ToolCall[] | undefined) ?? [];
  const results = (p.results as ToolResult[] | undefined) ?? [];
  const text = typeof p.text === "string" ? p.text : "";

  if (event.type === "system") {
    return (
      <Line tone="muted" label="system">
        {p.subtype === "init"
          ? `session start · model ${p.model ?? "?"}${p.toolCount ? ` · ${p.toolCount} tools` : ""}${
              p.permissionMode ? ` · ${p.permissionMode}` : ""
            }${p.cwd ? ` · ${p.cwd}` : ""}`
          : String(p.subtype ?? "")}
      </Line>
    );
  }

  if (event.type === "rate_limit_event") {
    return (
      <Line tone="warn" label="throttled">
        {String(p.rateLimit ?? "rate limited by the provider")}
      </Line>
    );
  }

  if (event.type === "gate") {
    const stages =
      (p.stages as Array<{ name: string; passed: boolean; output?: string; scope?: string }> | undefined) ?? [];
    const red = stages.find((s) => !s.passed);
    return (
      <Line tone={p.passed ? "ok" : "bad"} label="gate">
        {/* A narrowed stage says so — a fast gate should never look like a skipped one. */}
        {stages.map((s) => `${s.passed ? "✓" : "✗"} ${s.name}${s.scope ? ` (${s.scope})` : ""}`).join("  ")}
        {red?.output ? `\n${red.output.slice(0, 600)}` : ""}
      </Line>
    );
  }

  if (event.type === "needs_human") {
    return (
      <Line tone="warn" label="needs you">
        {`${p.what ?? ""}${p.credential ? ` · paste back: ${p.credential}` : ""}${p.url ? ` · ${p.url}` : ""}`}
      </Line>
    );
  }

  if (event.type === "prompt") {
    // The exact prompt sent to the agent for this attempt (#1).
    return (
      <Line tone="muted" label="prompt">
        {(typeof p.text === "string" ? p.text : "").slice(0, 4000)}
      </Line>
    );
  }

  if (event.type === "result") {
    const summary = typeof p.result === "string" ? p.result.trim() : "";
    return (
      <Line tone={p.outcome === "ok" ? "ok" : "bad"} label="result">
        {`${p.outcome ?? ""} → ${p.decision ?? ""}${p.reason ? ` (${p.reason})` : ""} · ${p.num_turns ?? 0} turns · $${Number(
          p.total_cost_usd ?? 0,
        ).toFixed(4)}`}
        {summary ? `\n\n${summary.slice(0, 1500)}` : ""}
      </Line>
    );
  }

  if (event.type === "memory") {
    return (
      <Line tone="muted" label="memory">
        {p.wrote !== undefined
          ? `remembered ${p.wrote} fact(s) + "${p.episode ?? ""}"`
          : `recalled ${p.recalled ?? 0} fact(s), ${p.episodes ?? 0} episode(s) via ${
              Array.isArray(p.via) ? (p.via as string[]).join("+") : "?"
            }`}
      </Line>
    );
  }

  if (event.type === "credentials") {
    return (
      <Line tone="warn" label="credentials">
        {`granted ${(p.granted as string[] | undefined)?.join(", ") ?? ""} · push ${p.push ?? "blocked"}`}
      </Line>
    );
  }

  if (event.type === "stopped" || event.type === "error") {
    return (
      <Line tone="bad" label={event.type}>
        {String(p.reason ?? p.message ?? "")}
      </Line>
    );
  }

  // assistant / user: the actual work — text, tool calls, tool answers.
  return (
    <>
      {text && (
        <Line tone="text" label="agent">
          {text}
        </Line>
      )}
      {p.thinking ? <Line tone="muted" label="thinking">{`${p.thinking} block(s)`}</Line> : null}
      {calls.map((c, i) => (
        <Line key={`c${i}`} tone="tool" label={c.name}>
          {c.detail ?? ""}
        </Line>
      ))}
      {results.map((r, i) => (
        <Line key={`r${i}`} tone={r.ok ? "muted" : "bad"} label={r.ok ? "→" : "→ error"}>
          {r.preview ?? (r.ok ? "ok" : "failed")}
        </Line>
      ))}
      {!text && !calls.length && !results.length && !p.thinking && (
        <Line tone="muted" label={event.type}>
          {""}
        </Line>
      )}
    </>
  );
}

const TONES: Record<string, string> = {
  muted: "text-slate-600",
  text: "text-slate-300",
  tool: "text-sky-300",
  ok: "text-emerald-300",
  bad: "text-rose-300",
  warn: "text-amber-300",
};

function Line({ tone, label, children }: { tone: keyof typeof TONES; label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2 py-0.5">
      <span className={`shrink-0 ${TONES[tone] ?? "text-slate-600"}`}>{label}</span>
      <span className="min-w-0 whitespace-pre-wrap break-words text-slate-400">{children}</span>
    </div>
  );
}

/**
 * The "needs you" panel (#14): the one screen where a human does the part no agent can —
 * create the bot, request the access, verify the domain — and hands back what it produced.
 * The value goes straight into the sealed credential store; it is never echoed back.
 */
function NeedsYouPanel({ taskId, request }: { taskId: string; request: HumanRequest }) {
  // One external step can produce several secrets — an exchange key pair is two values,
  // one with a passphrase is three — and the planner writes them as one comma-separated
  // list. Each gets its own box: pasting five values into one field would store a single
  // credential whose NAME is five words, which is useless as an environment variable.
  const wanted = (request.credentialName ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  const [values, setValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const filled = wanted.filter((n) => values[n]?.trim());

  async function resolve() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.resolveTask(taskId, {
        note: note.trim() || undefined,
        credentials: filled.map((name) => ({ name, value: values[name].trim() })),
      });
      setValues({});
      setNote("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 rounded-xl border border-violet-500/40 bg-violet-500/5 p-4">
      <h2 className="text-sm font-semibold text-violet-200">🖐 This one is on you</h2>
      <p className="mt-1 text-sm text-slate-200">{request.what}</p>
      {request.url && (
        <p className="mt-2 text-xs">
          <a
            href={request.url}
            target="_blank"
            rel="noreferrer noopener"
            className="text-violet-300 underline underline-offset-2 hover:text-violet-200"
          >
            {request.url}
          </a>
        </p>
      )}
      {request.instructions && (
        <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-slate-900/70 p-3 text-xs text-slate-300">
          {request.instructions}
        </pre>
      )}

      <div className="mt-4 flex flex-col gap-3">
        {wanted.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-slate-400">
              {wanted.length === 1 ? "Paste the value" : `Paste all ${wanted.length} values`} — each is
              stored as its own credential.
            </p>
            {wanted.map((name) => (
              <label key={name} className="flex flex-col gap-1">
                <span className="flex items-center gap-2 font-mono text-[11px] text-violet-300">
                  {name}
                  {values[name]?.trim() && <span className="text-emerald-400">✓</span>}
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  value={values[name] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
                  placeholder={`value for ${name}`}
                  disabled={busy}
                  className="w-full rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-mono text-sm"
                />
              </label>
            ))}
            <p className="text-[11px] text-slate-500">
              Each is sealed as a project credential, delivered to the agents that need it as an
              environment variable of that exact name, and scrubbed from transcripts. Nothing is ever
              read back — only a mask.
              {filled.length > 0 && filled.length < wanted.length && (
                <span className="ml-1 text-amber-400">
                  {wanted.length - filled.length} still empty — those will not be stored.
                </span>
              )}
            </p>
          </div>
        )}
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="anything the agent should know (optional)"
          disabled={busy}
          className="w-full rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm"
        />
        {error && <p className="text-xs text-rose-300">{error}</p>}
        <div className="flex items-center gap-3">
          <button
            onClick={() => void resolve()}
            disabled={busy || (wanted.length > 0 && filled.length === 0)}
            className="rounded bg-violet-500 px-3 py-1.5 text-sm font-medium text-slate-950 hover:bg-violet-400 disabled:opacity-50"
          >
            {busy
              ? "…"
              : filled.length > 0
                ? `Done — store ${filled.length} and unblock`
                : "Done — unblock this task"}
          </button>
          <span className="text-[11px] text-slate-500">
            The task resumes from the branch its last attempt left, and whatever it was blocking
            becomes ready.
          </span>
        </div>
      </div>
    </div>
  );
}

/** `a: null` means the question is out and the answer has not come back yet. */
type QA = { q: string; a: string | null; failed?: boolean };

/**
 * "It is working, and it has been working for this long."
 *
 * The assistant spawns a real agent, so an answer can take tens of seconds. A disabled
 * button is not feedback — it looks the same as a page that has died. The elapsed count
 * is the part that actually reassures: it proves something is still happening.
 */
function Thinking() {
  const reduce = useReducedMotion();
  const [ms, setMs] = useState(0);

  useEffect(() => {
    const started = Date.now();
    const id = setInterval(() => setMs(Date.now() - started), 100);
    return () => clearInterval(id);
  }, []);

  return (
    <p
      role="status"
      aria-live="polite"
      className="mt-1 flex items-center gap-2 rounded-lg bg-slate-800/60 p-2 text-slate-400"
    >
      <span className="flex items-center gap-1" aria-hidden="true">
        {[0, 1, 2].map((i) =>
          reduce ? (
            <span key={i} className="h-1.5 w-1.5 rounded-full bg-slate-500" />
          ) : (
            <motion.span
              key={i}
              className="h-1.5 w-1.5 rounded-full bg-emerald-400"
              animate={{ opacity: [0.2, 1, 0.2] }}
              transition={{ duration: 1.1, repeat: Infinity, ease: "easeInOut", delay: i * 0.18 }}
            />
          ),
        )}
      </span>
      thinking
      {/* Fixed width so the seconds ticking over cannot nudge the layout. */}
      <span className="w-10 text-right font-mono text-[10px] tabular-nums text-slate-500">
        {(ms / 1000).toFixed(1)}s
      </span>
    </p>
  );
}

/** In-app AI assistant for a task (#6): ask a question, get an answer with the task's context. */
function AssistantPanel({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<QA[]>([]);
  const tail = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  /** Grow the box with the text, up to the CSS max-height, then let it scroll. */
  const grow = () => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };

  // Keep the newest exchange in view — including the pending one, which is the whole
  // point: you should see your own question the instant you send it.
  useEffect(() => {
    tail.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [history.length, busy]);

  async function ask() {
    const q = msg.trim();
    if (!q || busy) return;
    setMsg("");
    // The box grew with the question; shrink it back now that it is gone.
    requestAnimationFrame(grow);
    setBusy(true);
    // The question lands in the thread immediately; the answer fills in underneath it.
    setHistory((h) => [...h, { q, a: null }]);
    const settle = (a: string, failed?: boolean) =>
      setHistory((h) => h.map((qa, i) => (i === h.length - 1 ? { ...qa, a, failed } : qa)));
    try {
      const { answer } = await api.askAssistant(taskId, q);
      settle(answer);
    } catch (e) {
      settle(`Could not reach the assistant: ${(e as Error).message}`, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-6 rounded-xl border border-slate-800 bg-slate-900/40">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-2 text-sm text-slate-300"
      >
        <span>🤖 Ask the assistant about this task</span>
        <span className="text-slate-500">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="border-t border-slate-800 p-4">
          {history.length > 0 && (
            <div className="mb-3 flex max-h-96 flex-col gap-3 overflow-y-auto">
              {history.map((qa, i) => (
                <motion.div
                  key={i}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.15 }}
                  className="text-xs"
                >
                  {/* pre-wrap: a pasted stack trace must keep its shape. */}
                  <p className="whitespace-pre-wrap text-slate-400">
                    <span className="font-semibold text-slate-300">You:</span> {qa.q}
                  </p>
                  {qa.a === null ? (
                    <Thinking />
                  ) : (
                    <p
                      className={`mt-1 whitespace-pre-wrap rounded-lg p-2 ${
                        qa.failed ? "bg-rose-500/10 text-rose-200" : "bg-slate-800/60 text-slate-200"
                      }`}
                    >
                      {qa.a}
                    </p>
                  )}
                </motion.div>
              ))}
              <div ref={tail} />
            </div>
          )}
          <div className="flex items-end gap-2">
            {/* A textarea, not an input: questions about a failed gate want a pasted
                error under them. Enter sends, Shift+Enter breaks the line. */}
            <textarea
              ref={box}
              value={msg}
              rows={1}
              onChange={(e) => {
                setMsg(e.target.value);
                grow();
              }}
              onKeyDown={(e) => {
                // isComposing: mid-IME Enter commits the candidate, it does not send.
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void ask();
                }
              }}
              placeholder={
                busy ? "Waiting for the answer…" : "Explain this task / why did it fail / translate the feedback…"
              }
              disabled={busy}
              className="max-h-40 min-w-0 flex-1 resize-none overflow-y-auto rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm leading-relaxed disabled:opacity-60"
            />
            <button
              onClick={() => void ask()}
              disabled={busy || !msg.trim()}
              className="flex items-center gap-1.5 rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-slate-950 hover:bg-emerald-500 disabled:opacity-50"
            >
              {busy && (
                <motion.span
                  className="h-3 w-3 rounded-full border-2 border-slate-950/30 border-t-slate-950"
                  animate={{ rotate: 360 }}
                  transition={{ duration: 0.8, repeat: Infinity, ease: "linear" }}
                  aria-hidden="true"
                />
              )}
              {busy ? "Asking" : "Ask"}
            </button>
          </div>
          <p className="mt-1.5 text-[10px] text-slate-600">
            <span className="font-mono text-slate-500">Enter</span> sends ·{" "}
            <span className="font-mono text-slate-500">Shift+Enter</span> new line
          </p>
        </div>
      )}
    </div>
  );
}
