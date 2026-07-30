import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { duration, tokens, usd } from "../format";
import { useLive } from "../live";
import { Run } from "../types";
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
          {task.feedback && (
            <p className={`mt-3 rounded-lg p-3 text-xs ${task.status === "failed" ? "bg-rose-500/10 text-rose-200" : "bg-amber-500/10 text-amber-200"}`}>
              <span className="font-semibold">Feedback:</span> {task.feedback}
            </p>
          )}
        </div>
      )}

      <h2 className="mb-3 text-sm font-medium text-slate-300">Runs ({runs.length})</h2>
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
                    className={`rounded px-2 py-0.5 font-mono text-[11px] ${s.passed ? "bg-emerald-500/15 text-emerald-300" : "bg-rose-500/15 text-rose-300"}`}
                  >
                    {s.passed ? "✓" : "✗"} {s.name}
                  </span>
                ))}
              </div>
            </div>
          )}
          <p className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Transcript</p>
          <div className="max-h-64 overflow-y-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-400">
            {events.length === 0 && <span className="text-slate-600">loading…</span>}
            {events.map((e) => (
              <div key={e.id} className="whitespace-pre-wrap py-0.5">
                <span className="text-slate-600">{e.type}</span>{" "}
                {summarize(e.type, e.payload)}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function summarize(type: string, payload: Record<string, unknown>): string {
  if (type === "result") {
    return `${payload.decision ?? ""} — ${payload.reason ?? ""} ($${payload.total_cost_usd ?? 0})`;
  }
  if (type === "assistant") return String(payload.text ?? "");
  if (type === "gate") return (payload as { passed?: boolean }).passed ? "passed" : "failed";
  if (type === "system") return `init (${payload.model ?? ""})`;
  return JSON.stringify(payload).slice(0, 160);
}
