import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { TIERS, worstCaseUsd } from "../complexity";
import { tokens, usd } from "../format";
import { useLive } from "../live";
import { Task, TaskStatus } from "../types";
import { ProgressBar, RoleBadge, Stat, StatusBadge } from "../ui";
import StatsPanel from "./StatsPanel";

const COLUMNS: { key: string; title: string; match: (s: TaskStatus) => boolean }[] = [
  { key: "planned", title: "Planned", match: (s) => s === "planned" },
  { key: "progress", title: "In progress", match: (s) => s === "queued" || s === "running" },
  // The lane for work no agent can finish — an external credential, access or approval.
  // It sits before Done because it is the column the operator is meant to act on.
  { key: "human", title: "🖐 Needs you", match: (s) => s === "needs_human" },
  { key: "done", title: "Done", match: (s) => s === "done" },
  { key: "failed", title: "Failed", match: (s) => s === "failed" },
];

/** Reviving work costs money, so the buttons say how much they are granting. */
function ProjectControls({
  projectId,
  status,
  failedCount,
  taskCount,
}: {
  projectId: string;
  status: string;
  failedCount: number;
  taskCount: number;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = async (what: string, fn: () => Promise<{ revived: number }>) => {
    setBusy(what);
    try {
      const { revived } = await fn();
      setNote(`revived ${revived} task${revived === 1 ? "" : "s"}`);
      setTimeout(() => setNote(null), 4000);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex items-center gap-2">
      {note && <span className="text-xs text-emerald-300">{note}</span>}
      {failedCount > 0 && (
        <button
          disabled={busy !== null}
          onClick={() => run("retry", () => api.retryFailed(projectId))}
          className="rounded-lg border border-amber-600 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-600/10 disabled:opacity-50"
          title="Bring every failed task back with a fresh allowance; each continues from its branch"
        >
          {busy === "retry" ? "…" : `↻ Retry ${failedCount} failed`}
        </button>
      )}
      {taskCount > 0 && status !== "running" && (
        <button
          disabled={busy !== null}
          onClick={() => {
            if (!confirm("Run every task of this plan again? History and telemetry are kept.")) return;
            void run("restart", () => api.restartProject(projectId));
          }}
          className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-slate-600 disabled:opacity-50"
          title="Re-run the whole plan (the plan itself is not regenerated)"
        >
          {busy === "restart" ? "…" : "⟲ Restart project"}
        </button>
      )}
    </div>
  );
}

/**
 * Stop / resume. Stopping kills the agents that are running right now; whatever they
 * committed stays on the task branch, so resuming continues from there instead of
 * paying for the same work twice.
 */
function RunControl({ projectId, status }: { projectId: string; status: string }) {
  const [busy, setBusy] = useState(false);
  const terminal = status === "done" || status === "failed";
  const stopped = status === "paused";
  if (terminal) return null;

  return (
    <button
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          if (stopped) await api.resumeProject(projectId);
          else await api.stopProject(projectId);
        } finally {
          setBusy(false);
        }
      }}
      className={`rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
        stopped
          ? "border-emerald-500 text-emerald-300 hover:bg-emerald-500/10"
          : "border-rose-600 text-rose-300 hover:bg-rose-600/10"
      }`}
    >
      {busy ? "…" : stopped ? "▶ Resume" : "■ Stop"}
    </button>
  );
}

/**
 * Per-project agent powers. Pushing is the one action that leaves this machine, so it
 * is off until a human turns it on — and it only works if a credential (SSH key or
 * token) was stored for the project.
 */
function ProjectPolicy({ projectId, allowPush }: { projectId: string; allowPush: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-2 flex items-center gap-3 text-xs">
      <label className="flex items-center gap-1.5 text-slate-400">
        <input
          type="checkbox"
          checked={allowPush}
          disabled={busy}
          onChange={async (e) => {
            setBusy(true);
            try {
              await api.setPolicy(projectId, { allowPush: e.target.checked });
            } finally {
              setBusy(false);
            }
          }}
        />
        agents may <span className="font-mono">git push</span>
      </label>
      <Link to={`/credentials?projectId=${projectId}`} className="text-slate-400 hover:text-slate-200">
        credentials →
      </Link>
    </div>
  );
}

export default function TasksPage() {
  const { id } = useParams<{ id: string }>();
  const live = useLive();

  useEffect(() => {
    if (id) live.ensureTasks(id);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!id) return null;
  const project = live.projects[id];
  const tasks = Object.values(live.tasks).filter((t) => t.projectId === id);
  const waitingOnYou = tasks.filter((t) => t.status === "needs_human").length;
  // Metrics are aggregates, so they are refetched whenever the board moves.
  const statsVersion =
    tasks.reduce((n, t) => n + t.attempts + (t.status === "done" ? 1 : 0), 0) + (project?.doneCount ?? 0);

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <Link to="/" className="text-xs text-slate-400 hover:text-slate-200">
        ← Projects
      </Link>
      <div className="mb-6 mt-2 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">{project?.name ?? "Project"}</h1>
          {project && (
            <p className="mt-1 text-xs text-slate-400">
              {project.doneCount}/{project.taskCount} done
              {project.failedCount > 0 && <span className="text-rose-400"> · {project.failedCount} failed</span>}
              {waitingOnYou > 0 && (
                <span className="text-violet-300"> · 🖐 {waitingOnYou} waiting on you</span>
              )}
              {project.planMode === "delta" && <span className="text-sky-300"> · delta on an existing repo</span>}
            </p>
          )}
          {project && id && <ProjectPolicy projectId={id} allowPush={Boolean(project.allowPush)} />}
        </div>
        {project && (
          <div className="flex items-center gap-6">
            <ProjectControls
              projectId={id!}
              status={project.status}
              failedCount={project.failedCount}
              taskCount={project.taskCount}
            />
            <RunControl projectId={id!} status={project.status} />
            <Stat label="Cost" value={usd(project.costMicroUsd)} />
            {tasks.length > 0 &&
              (() => {
                // Honest worst-case estimate: every task hitting its tier's money cap.
                const est = worstCaseUsd(tasks);
                const budget = (project.budgetMicroUsd ?? 0) / 1e6;
                const over = budget > 0 && est > budget;
                return (
                  <div className="flex flex-col" title="Worst case: every task hitting its complexity tier's money cap">
                    <span className="text-[11px] uppercase tracking-wide text-slate-500">Est. worst-case</span>
                    <span className={`font-mono text-sm ${over ? "text-amber-300" : "text-slate-200"}`}>
                      ${est.toFixed(0)}
                      {over && ` ⚠ > $${budget.toFixed(0)}`}
                    </span>
                  </div>
                );
              })()}
            <Stat label="Tokens" value={tokens(project.tokensIn + project.tokensOut)} />
            <div className="flex flex-col">
              <span className="text-[11px] uppercase tracking-wide text-slate-500">Budget</span>
              <button
                title="Raise the project budget"
                onClick={async () => {
                  const cur = (project.budgetMicroUsd ?? 0) / 1e6;
                  const input = prompt(`Raise project budget (USD). Current: $${cur.toFixed(0)}`, String(Math.ceil(cur)));
                  const val = input == null ? NaN : Number(input);
                  if (Number.isFinite(val) && val > 0) await api.setBudget(id!, val);
                }}
                className="text-left font-mono text-sm text-slate-200 hover:text-emerald-300"
              >
                {usd(project.budgetMicroUsd)} <span className="text-[11px] text-slate-500">↑</span>
              </button>
            </div>
            <div className="w-40">
              <ProgressBar value={project.progress} />
            </div>
          </div>
        )}
      </div>

      {id && <StatsPanel projectId={id} version={statsVersion} />}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-5">
        {COLUMNS.map((col) => {
          const items = tasks.filter((t) => col.match(t.status));
          return (
            <div key={col.key} className="rounded-xl bg-slate-900/40 p-3">
              <div className="mb-3 flex items-center justify-between px-1">
                <h3 className="text-sm font-medium text-slate-300">{col.title}</h3>
                <span className="rounded-full bg-slate-800 px-2 text-xs text-slate-400">{items.length}</span>
              </div>
              <div className="flex flex-col gap-2">
                <AnimatePresence>
                  {items.map((t) => (
                    <TaskCard key={t.id} task={t} projectId={id} />
                  ))}
                </AnimatePresence>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TaskCard({ task, projectId }: { task: Task; projectId: string }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.2 }}
    >
      <Link
        to={`/projects/${projectId}/tasks/${task.id}`}
        className="block rounded-lg border border-slate-800 bg-slate-900 p-3 hover:border-slate-700"
      >
        <div className="mb-2 flex items-start justify-between gap-2">
          <span className="text-sm font-medium leading-tight">{task.title}</span>
          <RoleBadge role={task.role} />
        </div>
        <div className="mb-2 flex items-center gap-2 text-[11px]">
          <span
            className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-slate-400"
            title="Scheduling priority — lower runs first"
          >
            #{task.priority}
          </span>
          <select
            value={task.complexity}
            disabled={busy}
            onClick={(e) => {
              // The card is a link; interacting with the select must not navigate.
              e.preventDefault();
              e.stopPropagation();
            }}
            onChange={async (e) => {
              e.preventDefault();
              e.stopPropagation();
              const c = Number(e.target.value);
              setBusy(true);
              try {
                await api.setComplexity(task.id, c);
              } finally {
                setBusy(false);
              }
            }}
            className="rounded border border-slate-700 bg-slate-800 px-1 py-0.5 text-[11px] text-slate-200"
            title="Complexity tier — sets this task's turn & money budget"
          >
            {TIERS.map((t) => (
              <option key={t.tier} value={t.tier}>
                T{t.tier} {t.name} (${t.maxUsd}/{t.maxTurns}t)
              </option>
            ))}
          </select>
        </div>
        <div className="mb-2 flex items-center gap-2">
          <StatusBadge status={task.status} />
          {task.attempts > 0 && <span className="text-[11px] text-slate-500">attempt {task.attempts}</span>}
          {note && <span className="text-[11px] text-emerald-300">{note}</span>}
          {task.status === "failed" && (
            <button
              disabled={busy}
              onClick={async (e) => {
                // The card is a link; reviving must not navigate away.
                e.preventDefault();
                e.stopPropagation();
                setBusy(true);
                try {
                  const { revived } = await api.retryTask(task.id);
                  // A revive also brings back what this task alone was blocking.
                  if (revived > 1) setNote(`+${revived - 1} unblocked`);
                  setTimeout(() => setNote(null), 4000);
                } finally {
                  setBusy(false);
                }
              }}
              className="ml-auto rounded border border-amber-600 px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-600/10 disabled:opacity-50"
              title="Revive this task with a fresh allowance; it continues from its branch"
            >
              {busy ? "…" : "↻ retry"}
            </button>
          )}
        </div>
        {task.status === "needs_human" && task.humanRequest && (
          <div className="mb-2 rounded border border-violet-500/40 bg-violet-500/10 p-2 text-[11px] text-violet-200">
            <p className="font-medium">{task.humanRequest.what}</p>
            {task.humanRequest.credentialName && (
              <p className="mt-1 font-mono text-violet-300">needs: {task.humanRequest.credentialName}</p>
            )}
            <p className="mt-1 text-violet-300/80">open the task to do it →</p>
          </div>
        )}
        {(task.status === "done" || task.status === "failed") && (
          <div className="mb-2 flex gap-3 text-[11px] text-slate-500">
            <span className="font-mono">{usd(task.costMicroUsd)}</span>
            <span className="font-mono">{tokens(task.tokensIn + task.tokensOut)} tok</span>
          </div>
        )}
        {task.feedback && task.status !== "needs_human" && (
          <p className={`mt-1 line-clamp-3 rounded p-2 text-[11px] ${task.status === "failed" ? "bg-rose-500/10 text-rose-200" : "bg-amber-500/10 text-amber-200"}`}>
            {task.feedback}
          </p>
        )}
      </Link>
    </motion.div>
  );
}
