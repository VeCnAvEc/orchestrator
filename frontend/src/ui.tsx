import { AgentRole, TaskStatus } from "./types";
import { pct } from "./format";

const TASK_COLORS: Record<TaskStatus, string> = {
  planned: "bg-slate-700/60 text-slate-300 ring-slate-600",
  queued: "bg-amber-500/15 text-amber-300 ring-amber-500/40",
  running: "bg-blue-500/15 text-blue-300 ring-blue-500/40",
  done: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40",
  failed: "bg-rose-500/15 text-rose-300 ring-rose-500/40",
  // Not a failure — an invitation. Violet keeps it distinct from both red and amber.
  needs_human: "bg-violet-500/15 text-violet-300 ring-violet-500/40",
};

/** Human-facing wording; the wire keeps the enum. */
const STATUS_LABEL: Record<string, string> = { needs_human: "needs you" };

export function StatusBadge({ status }: { status: string }) {
  const cls = TASK_COLORS[status as TaskStatus] ?? "bg-slate-700 text-slate-300 ring-slate-600";
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${cls}`}>
      {status === "running" && (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
      )}
      {status === "needs_human" && <span>🖐</span>}
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

const ROLE_COLORS: Record<AgentRole, string> = {
  planner: "text-violet-300",
  backend: "text-sky-300",
  frontend: "text-teal-300",
  designer: "text-fuchsia-300",
  qa: "text-amber-300",
  security: "text-rose-300",
  validator: "text-slate-400",
};

export function RoleBadge({ role }: { role: AgentRole }) {
  return (
    <span className={`font-mono text-[11px] uppercase tracking-wide ${ROLE_COLORS[role] ?? "text-slate-400"}`}>
      {role}
    </span>
  );
}

/**
 * Model families, coloured so a board full of cards can be scanned for "what is this
 * plan actually running on" without reading. Matched on a substring because the manifest
 * may name either an alias (`opus`) or a full id (`claude-opus-5`).
 */
const MODEL_COLORS: [test: string, cls: string][] = [
  ["fable", "text-fuchsia-300 ring-fuchsia-500/30 bg-fuchsia-500/10"],
  ["opus", "text-violet-300 ring-violet-500/30 bg-violet-500/10"],
  ["sonnet", "text-sky-300 ring-sky-500/30 bg-sky-500/10"],
  ["haiku", "text-teal-300 ring-teal-500/30 bg-teal-500/10"],
];

function modelColor(model: string): string {
  const hit = MODEL_COLORS.find(([t]) => model.toLowerCase().includes(t));
  return hit ? hit[1] : "text-slate-300 ring-slate-600 bg-slate-800";
}

/** `claude-haiku-4-5-20251001` → `haiku-4-5`. The full id stays in the tooltip. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/**
 * Which model is working on this task. `planned` means the task has not been dispatched
 * yet, so this is the router's intent (what it *will* run on) rather than a fact — shown
 * dimmed with an arrow so the two are never confused.
 */
export function ModelBadge({
  model,
  running = false,
  planned = false,
}: {
  model: string;
  running?: boolean;
  planned?: boolean;
}) {
  const title = planned
    ? `Will run on ${model} (role + complexity tier decide; change the tier to change the model)`
    : running
      ? `Running on ${model}`
      : `Last ran on ${model}`;
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] ring-1 ring-inset ${
        planned ? "bg-slate-800/60 text-slate-500 ring-slate-700" : modelColor(model)
      }`}
    >
      {running && <span className="h-1 w-1 animate-pulse rounded-full bg-current" />}
      {planned && <span className="text-slate-600">→</span>}
      {shortModel(model)}
    </span>
  );
}

export function ProgressBar({ value }: { value: number }) {
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
      <div
        className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-[width] duration-500"
        style={{ width: pct(value) }}
      />
    </div>
  );
}

export function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-[11px] uppercase tracking-wide text-slate-500">{label}</span>
      <span className="font-mono text-sm text-slate-200">{value}</span>
    </div>
  );
}

export function ConnDot({ connected }: { connected: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-400">
      <span className={`h-2 w-2 rounded-full ${connected ? "bg-emerald-400" : "bg-slate-600"}`} />
      {connected ? "live" : "offline"}
    </span>
  );
}
