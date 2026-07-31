import { useEffect, useState } from "react";
import { api } from "../api";
import { duration, pct, tokens, usd } from "../format";
import { ProjectStats } from "../types";

/**
 * The numbers a human needs while a project is running: how far it got, what it cost,
 * and — the part most dashboards hide — how much of that spend produced nothing.
 * Refreshed on every live store event, so it moves with the board.
 */
export default function StatsPanel({ projectId, version }: { projectId: string; version: number }) {
  const [stats, setStats] = useState<ProjectStats | null>(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    let alive = true;
    api
      .getStats(projectId)
      .then((s) => alive && setStats(s))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [projectId, version]);

  if (!stats) return null;
  const s = stats;

  return (
    <section className="mb-6 rounded-xl border border-slate-800 bg-slate-900/40">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left"
      >
        <span className="text-sm font-medium text-slate-300">Metrics</span>
        <span className="text-xs text-slate-500">{open ? "hide" : "show"}</span>
      </button>

      {open && (
        <div className="border-t border-slate-800 p-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Metric label="Runs" value={`${s.runs.total}`} sub={`${s.runs.success} merged · ${s.runs.failed} not`} />
            <Metric
              label="Attempts"
              value={`${s.tasks.attempts}`}
              sub={s.tasks.retried ? `${s.tasks.retried} task(s) retried` : "no retries"}
            />
            <Metric
              label="Gate"
              value={s.gate.ran ? pct(s.gate.passRate) : "—"}
              sub={s.gate.ran ? `${s.gate.passed}/${s.gate.ran} passed` : "never ran"}
              tone={s.gate.ran && s.gate.passRate < 0.5 ? "warn" : "normal"}
            />
            <Metric
              label="Cut off"
              value={`${s.runs.cutOff}`}
              sub="hit a turn/time limit"
              tone={s.runs.cutOff > 0 ? "warn" : "normal"}
            />
            <Metric
              label="Spent w/o merge"
              value={usd(s.cost.wastedMicroUsd)}
              sub={s.cost.totalMicroUsd ? `${pct(s.cost.wastedMicroUsd / s.cost.totalMicroUsd)} of spend` : "—"}
              tone={s.cost.wastedMicroUsd > s.cost.totalMicroUsd / 2 ? "warn" : "normal"}
            />
            <Metric
              label="Avg per done task"
              value={usd(s.cost.avgPerDoneTaskMicroUsd)}
              sub={`${tokens(s.tokens.in + s.tokens.out)} tokens total`}
            />
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div>
              <h4 className="mb-2 text-xs font-medium text-slate-400">Budget</h4>
              <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full ${s.cost.budgetUsed > 0.85 ? "bg-rose-500" : "bg-emerald-500"}`}
                  style={{ width: `${Math.min(100, s.cost.budgetUsed * 100)}%` }}
                />
              </div>
              <p className="mt-1 text-xs text-slate-500">
                {usd(s.cost.totalMicroUsd)} of {s.cost.budgetMicroUsd ? usd(s.cost.budgetMicroUsd) : "∞"}
                {s.tasks.boosted > 0 && (
                  <> · {s.tasks.boosted} task(s) granted {usd(s.tasks.boostMicroUsd)} extra</>
                )}
              </p>
              <h4 className="mb-2 mt-4 text-xs font-medium text-slate-400">Time</h4>
              <p className="text-xs text-slate-500">
                elapsed {duration(s.time.elapsedMs)} · inside agents {duration(s.time.agentMs)} · longest run{" "}
                {duration(s.time.longestRunMs)}
              </p>
            </div>

            <Breakdown title="By role" buckets={s.cost.byRole} />
            <Breakdown title="By model" buckets={s.cost.byModel} />
          </div>

          {Object.keys(s.gate.failedStages).length > 0 && (
            <p className="mt-4 text-xs text-slate-500">
              Gate rejections by stage:{" "}
              {Object.entries(s.gate.failedStages)
                .map(([name, n]) => `${name} ×${n}`)
                .join(" · ")}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Metric({
  label,
  value,
  sub,
  tone = "normal",
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: "normal" | "warn";
}) {
  return (
    <div className="rounded-lg bg-slate-900/60 p-3">
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-0.5 font-mono text-lg ${tone === "warn" ? "text-amber-300" : "text-slate-100"}`}>
        {value}
      </div>
      {sub && <div className="mt-0.5 text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}

function Breakdown({ title, buckets }: { title: string; buckets: ProjectStats["cost"]["byRole"] }) {
  const rows = Object.entries(buckets).sort((a, b) => b[1].costMicroUsd - a[1].costMicroUsd);
  if (!rows.length) return null;
  const max = Math.max(...rows.map(([, b]) => b.costMicroUsd), 1);
  return (
    <div>
      <h4 className="mb-2 text-xs font-medium text-slate-400">{title}</h4>
      <div className="space-y-1.5">
        {rows.map(([name, b]) => (
          <div key={name} className="text-xs">
            <div className="flex items-baseline justify-between">
              <span className="text-slate-300">{name}</span>
              <span className="font-mono text-slate-400">
                {usd(b.costMicroUsd)} · {b.runs} run{b.runs === 1 ? "" : "s"}
              </span>
            </div>
            <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-slate-800">
              <div className="h-full bg-slate-600" style={{ width: `${(b.costMicroUsd / max) * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
