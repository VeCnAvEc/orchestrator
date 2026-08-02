import { useEffect, useState } from "react";
import { api } from "../api";

type SkillMeta = { name: string; bytes: number; roles: string[] };

/** View / add / edit the skills every agent follows (agents/skills/*.md) — backlog #4. */
export default function SkillsPage() {
  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState("");

  async function refresh() {
    setSkills(await api.listSkills());
  }
  useEffect(() => {
    void refresh();
  }, []);

  async function open(name: string) {
    const s = await api.getSkill(name);
    setSelected(name);
    setContent(s.content);
    setDirty(false);
  }

  async function save() {
    if (!selected) return;
    setBusy(true);
    try {
      await api.upsertSkill(selected, content);
      setDirty(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    const name = newName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) {
      alert("Skill name: a-z, 0-9, - only (e.g. api-design)");
      return;
    }
    await api.upsertSkill(name, `# ${name}\n\nInstructions the agent must follow.\n`);
    setNewName("");
    await refresh();
    await open(name);
  }

  async function remove(name: string) {
    if (!confirm(`Delete skill "${name}"?`)) return;
    await api.deleteSkill(name);
    if (selected === name) {
      setSelected(null);
      setContent("");
    }
    await refresh();
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <h1 className="mb-1 text-xl font-semibold">Skills</h1>
      <p className="mb-6 max-w-3xl text-sm leading-relaxed text-slate-400">
        The shared library. A skill is instructional markdown an agent must follow — wired to
        roles in <span className="font-mono text-slate-300">agents/manifest.json</span>, and
        picked per project when a project is created. Projects reference these files rather than
        copying them, so an edit here reaches every project using the skill on its next agent run.
      </p>
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[280px_1fr]">
        {/* list */}
        <div className="flex flex-col gap-2">
          {skills.map((s) => (
            <button
              key={s.name}
              onClick={() => void open(s.name)}
              className={`rounded-lg border p-3 text-left transition ${
                selected === s.name
                  ? "border-emerald-600 bg-emerald-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm">{s.name}</span>
                <span className="text-[11px] text-slate-500">{(s.bytes / 1024).toFixed(1)}kb</span>
              </div>
              {/* Roles come from the manifest. No role there does not mean unused — a
                  project can still pick the skill up at intake. */}
              <div className="mt-1 text-[11px] text-slate-500">
                {s.roles.join(", ") || "no role in the manifest — projects can still pick it"}
              </div>
            </button>
          ))}
          <div className="mt-2 flex gap-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="new-skill-name"
              className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-sm"
            />
            <button
              onClick={() => void create()}
              className="rounded bg-emerald-600 px-3 py-1 text-sm font-medium text-slate-950 hover:bg-emerald-500"
            >
              Add
            </button>
          </div>
        </div>

        {/* editor */}
        <div className="flex flex-col">
          {selected ? (
            <>
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-sm text-slate-300">{selected}.md</span>
                <div className="flex gap-2">
                  <button
                    disabled={!dirty || busy}
                    onClick={() => void save()}
                    className="rounded bg-emerald-600 px-3 py-1 text-sm font-medium text-slate-950 hover:bg-emerald-500 disabled:opacity-40"
                  >
                    {busy ? "Saving…" : dirty ? "Save" : "Saved"}
                  </button>
                  <button
                    onClick={() => void remove(selected)}
                    className="rounded border border-slate-700 px-3 py-1 text-sm text-slate-400 hover:border-rose-600 hover:text-rose-300"
                  >
                    Delete
                  </button>
                </div>
              </div>
              <textarea
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  setDirty(true);
                }}
                spellCheck={false}
                className="h-[60vh] w-full resize-none rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-200"
              />
            </>
          ) : (
            <div className="grid h-full place-items-center rounded-lg border border-dashed border-slate-800 text-sm text-slate-500">
              Select a skill to view or edit, or add a new one.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
