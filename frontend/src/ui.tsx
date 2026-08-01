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
