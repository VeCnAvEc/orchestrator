import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api";
import { pct, tokens, usd } from "../format";
import { useLive } from "../live";
import SkillPicker from "../SkillPicker";
import { ProjectSkillInput } from "../types";
import { ProgressBar, Stat, StatusBadge } from "../ui";

const SAMPLE_SPEC = `Build a minimal CRM: contacts and deals.
- Contacts: list, create, edit, delete.
- Deals: linked to a contact, board grouped by stage, move a deal between stages.
- REST API + a React UI, with tests and a security review.`;

export default function ProjectsPage() {
  const live = useLive();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [deleted, setDeleted] = useState<Set<string>>(new Set());

  useEffect(() => live.ensureProjects(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const projects = Object.values(live.projects)
    .filter((p) => !deleted.has(p.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  async function onDelete(id: string, name: string) {
    if (!confirm(`Delete project "${name}"? This removes its tasks, runs and repo — cannot be undone.`)) return;
    setDeleted((d) => new Set(d).add(id)); // hide immediately
    await api.deleteProject(id).catch(() => setDeleted((d) => { const n = new Set(d); n.delete(id); return n; }));
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-xl font-semibold">Projects</h1>
        <button
          onClick={() => setOpen(true)}
          className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400"
        >
          + New project
        </button>
      </div>

      {projects.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-800 p-12 text-center text-slate-500">
          No projects yet. Submit a spec to start the orchestrator.
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <AnimatePresence>
          {projects.map((p) => (
            <motion.div
              key={p.id}
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
            >
              <Link
                to={`/projects/${p.id}`}
                className="block rounded-xl border border-slate-800 bg-slate-900/60 p-5 transition hover:border-slate-700 hover:bg-slate-900"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <h2 className="font-medium leading-tight">
                    {p.name}
                    {p.planMode === "delta" && (
                      <span className="ml-2 rounded bg-sky-500/15 px-1.5 py-0.5 align-middle text-[10px] font-medium uppercase tracking-wide text-sky-300">
                        delta
                      </span>
                    )}
                  </h2>
                  <div className="flex items-center gap-2">
                    <StatusBadge status={p.status} />
                    <button
                      title="Delete project"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void onDelete(p.id, p.name);
                      }}
                      className="rounded border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-400 hover:border-rose-600 hover:text-rose-300"
                    >
                      ✕
                    </button>
                  </div>
                </div>
                <div className="mb-2 flex items-center justify-between text-xs text-slate-400">
                  <span>
                    {p.doneCount}/{p.taskCount} tasks
                    {p.failedCount > 0 && <span className="text-rose-400"> · {p.failedCount} failed</span>}
                  </span>
                  <span className="font-mono">{pct(p.progress)}</span>
                </div>
                <ProgressBar value={p.progress} />
                <div className="mt-4 flex justify-between">
                  <Stat label="Cost" value={usd(p.costMicroUsd)} />
                  <Stat label="Tokens" value={tokens(p.tokensIn + p.tokensOut)} />
                  <Stat label="Budget" value={usd(p.budgetMicroUsd)} />
                </div>
              </Link>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>

      {open && <NewProjectModal onClose={() => setOpen(false)} onCreated={(id) => nav(`/projects/${id}`)} />}
    </div>
  );
}

function NewProjectModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("Demo CRM");
  const [spec, setSpec] = useState(SAMPLE_SPEC);
  const [budget, setBudget] = useState(25);
  const [repoDir, setRepoDir] = useState("");
  // Skills are their own step, not an optional field further down the form: what the
  // agents are bound by is a decision, and a decision you can scroll past is not asked.
  const [step, setStep] = useState<"spec" | "skills">("spec");
  const [skills, setSkills] = useState<ProjectSkillInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function readFile(f: File) {
    const text = await f.text();
    setSpec(text);
    if (!name || name === "Demo CRM") setName(f.name.replace(/\.md$/i, ""));
  }

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const p = await api.createProject({
        name,
        spec,
        budgetUsd: budget,
        ...(repoDir.trim() ? { repoDir: repoDir.trim() } : {}),
        skills,
      });
      onCreated(p.id);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <motion.div
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        className={`max-h-[88vh] w-full overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 p-6 ${
          step === "skills" ? "max-w-2xl" : "max-w-lg"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-lg font-semibold">New project</h2>
          <span className="text-[11px] text-slate-500">
            <span className={step === "spec" ? "text-slate-300" : ""}>1 · spec</span>
            {" → "}
            <span className={step === "skills" ? "text-slate-300" : ""}>2 · skills</span>
          </span>
        </div>
        {step === "skills" ? (
          <>
            <p className="mb-3 text-xs leading-relaxed text-slate-400">
              What every agent on this project must follow, on top of what its role already carries.
              Pick from the shared library, or write/upload skills that belong to this project alone.
            </p>
            <SkillPicker value={skills} onChange={setSkills} />
            {err && <p className="mt-3 text-xs text-rose-400">{err}</p>}
            <div className="mt-5 flex justify-between gap-2">
              <button
                onClick={() => setStep("spec")}
                className="rounded-lg px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
              >
                ← Back
              </button>
              <button
                onClick={submit}
                disabled={busy}
                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                {busy
                  ? "Starting…"
                  : skills.length
                    ? `Start with ${skills.length} skill${skills.length === 1 ? "" : "s"}`
                    : "Start without project skills"}
              </button>
            </div>
          </>
        ) : (
          <>
        <label className="mb-1 block text-xs text-slate-400">Name</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mb-4 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
        />
        <div className="mb-1 flex items-center justify-between">
          <label className="block text-xs text-slate-400">
            {repoDir.trim() ? "Change request (delta on the existing code)" : "Spec (TZ)"}
          </label>
          <label className="cursor-pointer text-xs text-emerald-400 hover:underline">
            upload .md
            <input
              type="file"
              accept=".md,.txt"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])}
            />
          </label>
        </div>
        <textarea
          value={spec}
          onChange={(e) => setSpec(e.target.value)}
          rows={7}
          className="mb-4 w-full resize-none rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs outline-none focus:border-emerald-500"
        />
        <label className="mb-1 block text-xs text-slate-400">
          Existing repo <span className="text-slate-500">(optional — brownfield)</span>
        </label>
        <input
          value={repoDir}
          onChange={(e) => setRepoDir(e.target.value)}
          placeholder="/absolute/path/to/a/clean/git/repo"
          className="mb-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs outline-none focus:border-emerald-500"
        />
        <p className="mb-4 text-[11px] leading-relaxed text-slate-500">
          {repoDir.trim()
            ? "Delta mode: the planner treats the current code as an immutable baseline, commits a change proposal to spec/changes/, and agents extend what is already there."
            : "Leave empty to bootstrap a fresh repo in workspace/."}
        </p>
        <div className="mb-5 flex items-center gap-3">
          <label className="text-xs text-slate-400">Budget $</label>
          <input
            type="number"
            value={budget}
            onChange={(e) => setBudget(Number(e.target.value))}
            className="w-24 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm outline-none focus:border-emerald-500"
          />
        </div>
        {err && <p className="mb-3 text-xs text-rose-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-300 hover:bg-slate-800">
            Cancel
          </button>
          <button
            onClick={() => setStep("skills")}
            disabled={busy || !name || !spec}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            Next: skills →
          </button>
        </div>
          </>
        )}
      </motion.div>
    </div>
  );
}
