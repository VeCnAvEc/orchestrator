import { AnimatePresence, motion } from "framer-motion";
import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { tokens, usd } from "../format";
import { useLive } from "../live";
import { Task, TaskStatus } from "../types";
import { ProgressBar, RoleBadge, Stat, StatusBadge } from "../ui";

const COLUMNS: { key: string; title: string; match: (s: TaskStatus) => boolean }[] = [
  { key: "planned", title: "Planned", match: (s) => s === "planned" },
  { key: "progress", title: "In progress", match: (s) => s === "queued" || s === "running" },
  { key: "done", title: "Done", match: (s) => s === "done" },
  { key: "failed", title: "Failed", match: (s) => s === "failed" },
];

export default function TasksPage() {
  const { id } = useParams<{ id: string }>();
  const live = useLive();

  useEffect(() => {
    if (id) live.ensureTasks(id);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!id) return null;
  const project = live.projects[id];
  const tasks = Object.values(live.tasks).filter((t) => t.projectId === id);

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
            </p>
          )}
        </div>
        {project && (
          <div className="flex items-center gap-6">
            <Stat label="Cost" value={usd(project.costMicroUsd)} />
            <Stat label="Tokens" value={tokens(project.tokensIn + project.tokensOut)} />
            <div className="w-40">
              <ProgressBar value={project.progress} />
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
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
        <div className="mb-2 flex items-center gap-2">
          <StatusBadge status={task.status} />
          {task.attempts > 0 && (
            <span className="text-[11px] text-slate-500">
              attempt {task.attempts}
            </span>
          )}
        </div>
        {(task.status === "done" || task.status === "failed") && (
          <div className="mb-2 flex gap-3 text-[11px] text-slate-500">
            <span className="font-mono">{usd(task.costMicroUsd)}</span>
            <span className="font-mono">{tokens(task.tokensIn + task.tokensOut)} tok</span>
          </div>
        )}
        {task.feedback && (
          <p className={`mt-1 line-clamp-3 rounded p-2 text-[11px] ${task.status === "failed" ? "bg-rose-500/10 text-rose-200" : "bg-amber-500/10 text-amber-200"}`}>
            {task.feedback}
          </p>
        )}
      </Link>
    </motion.div>
  );
}
