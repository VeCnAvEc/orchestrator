import { useEffect, useState } from "react";
import { api } from "./api";
import { AgentRole, ProjectSkillInput } from "./types";

const ROLES: AgentRole[] = ["planner", "backend", "frontend", "designer", "qa", "security", "validator"];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;

/** `Our API Style.md` → `our-api-style`, so an uploaded file lands with a valid slug. */
function slug(raw: string): string {
  return raw
    .replace(/\.mdx?$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 61);
}

/**
 * Roles the manifest already gives a skill to. The API reports `(all roles)` for the
 * shared skills every agent carries.
 */
function coveredRoles(manifestRoles: string[] | undefined): Set<AgentRole> {
  if (!manifestRoles?.length) return new Set();
  if (manifestRoles.includes("(all roles)")) return new Set(ROLES);
  return new Set(manifestRoles.filter((r): r is AgentRole => (ROLES as string[]).includes(r)));
}

/**
 * Which roles a skill is given to. Empty means every role — that is the common case, so
 * it is the default and reads as one chip rather than seven.
 *
 * `covered` are the roles that already carry this skill from `agents/manifest.json`.
 * Picking one of those adds nothing to that role's prompt (the composer drops the
 * duplicate), so they are marked rather than silently accepted.
 */
function RolePicker({
  roles,
  covered,
  onChange,
}: {
  roles: AgentRole[];
  covered?: Set<AgentRole>;
  onChange: (r: AgentRole[]) => void;
}) {
  const all = roles.length === 0;
  const has = (r: AgentRole) => covered?.has(r) ?? false;
  const target = all ? ROLES : roles;
  const adds = target.filter((r) => !has(r));

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => onChange([])}
          className={`rounded px-1.5 py-0.5 text-[10px] ring-1 ring-inset ${
            all
              ? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40"
              : "text-slate-500 ring-slate-700 hover:text-slate-300"
          }`}
        >
          all roles
        </button>
        {ROLES.map((r) => {
          const on = roles.includes(r);
          const already = has(r);
          return (
            <button
              key={r}
              type="button"
              title={already ? `${r} already carries this skill from the manifest` : undefined}
              onClick={() => onChange(on ? roles.filter((x) => x !== r) : [...roles, r])}
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ring-1 ring-inset ${
                on
                  ? already
                    ? "bg-slate-700/40 text-slate-400 ring-slate-600 line-through"
                    : "bg-sky-500/15 text-sky-300 ring-sky-500/40"
                  : already
                    ? "text-slate-700 ring-slate-800/60"
                    : "text-slate-600 ring-slate-800 hover:text-slate-400"
              }`}
            >
              {/* Decoration only: the button's accessible name stays the role. */}
              {already && <span aria-hidden="true">✓</span>}
              {r}
            </button>
          );
        })}
      </div>
      {covered && covered.size > 0 && (
        <p className="text-[10px] text-slate-500">
          {adds.length === 0 ? (
            <span className="text-amber-400/80">
              adds nothing — every role selected already carries this skill
            </span>
          ) : (
            <>
              reaches <span className="font-mono text-slate-400">{adds.join(", ")}</span>
              {adds.length < target.length && " (the rest already have it)"}
            </>
          )}
        </p>
      )}
    </div>
  );
}

/**
 * The project's skill set: pick from the shared library, and/or write/upload skills that
 * belong to this project alone. Controlled — the parent owns the value, so the same
 * component serves both the intake step and editing a live project.
 */
export default function SkillPicker({
  value,
  onChange,
}: {
  value: ProjectSkillInput[];
  onChange: (skills: ProjectSkillInput[]) => void;
}) {
  const [library, setLibrary] = useState<{ name: string; bytes: number; roles: string[] }[]>([]);
  const [draft, setDraft] = useState<{ name: string; content: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api.listSkills().then(setLibrary).catch(() => setLibrary([]));
  }, []);

  const byName = (n: string) => value.find((s) => s.name === n);
  const custom = value.filter((s) => s.source === "custom");

  const toggleLibrary = (name: string) =>
    onChange(byName(name) ? value.filter((s) => s.name !== name) : [...value, { name, source: "library", roles: [] }]);

  const setRoles = (name: string, roles: AgentRole[]) =>
    onChange(value.map((s) => (s.name === name ? { ...s, roles } : s)));

  function addCustom(name: string, content: string) {
    const n = slug(name);
    if (!NAME_RE.test(n)) return setErr("Name: a-z, 0-9 and - only (e.g. api-conventions)");
    if (byName(n)) return setErr(`"${n}" is already on this project`);
    if (!content.trim()) return setErr("A custom skill needs some instructions in it");
    onChange([...value, { name: n, source: "custom", content, roles: [] }]);
    setDraft(null);
    setErr(null);
  }

  async function upload(file: File) {
    addCustom(slug(file.name), await file.text());
  }

  return (
    <div className="flex flex-col gap-4">
      {/* library */}
      <div>
        <div className="mb-1 flex items-baseline justify-between">
          <span className="text-xs text-slate-400">From the shared library</span>
          <a href="/skills" target="_blank" rel="noreferrer" className="text-[11px] text-slate-500 hover:text-slate-300">
            manage library →
          </a>
        </div>
        <div className="max-h-44 overflow-y-auto rounded-lg border border-slate-800">
          {library.length === 0 && (
            <p className="p-3 text-[11px] text-slate-500">
              The library is empty. Add skills on the Skills page, or write one below.
            </p>
          )}
          {library.map((s) => {
            const picked = byName(s.name);
            const covered = coveredRoles(s.roles);
            const everyone = covered.size === ROLES.length;
            return (
              <div key={s.name} className="border-b border-slate-800/70 px-3 py-2 last:border-b-0">
                <label className="flex cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={Boolean(picked)} onChange={() => toggleLibrary(s.name)} />
                  <span className="font-mono text-xs text-slate-200">{s.name}</span>
                  <span className="text-[10px] text-slate-600">{(s.bytes / 1024).toFixed(1)}kb</span>
                </label>
                {/* What the roster already does with this skill, so "do I need to pick it?"
                    is answerable here instead of by reading agents/manifest.json. */}
                <p className="mt-0.5 pl-6 text-[10px] text-slate-500">
                  {covered.size === 0 ? (
                    <span className="text-slate-400">
                      not wired to any role — pick it here to use it
                    </span>
                  ) : everyone ? (
                    <>already carried by <span className="text-slate-400">every role</span></>
                  ) : (
                    <>
                      already carried by <span className="font-mono text-slate-400">{[...covered].join(", ")}</span>
                    </>
                  )}
                </p>
                {picked && (
                  <div className="mt-1.5 pl-6">
                    <RolePicker
                      roles={picked.roles ?? []}
                      covered={covered}
                      onChange={(r) => setRoles(s.name, r)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* custom */}
      <div>
        <div className="mb-1 flex items-baseline justify-between">
          <span className="text-xs text-slate-400">This project&apos;s own</span>
          <label className="cursor-pointer text-[11px] text-emerald-400 hover:underline">
            upload .md
            <input
              type="file"
              accept=".md,.txt"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])}
            />
          </label>
        </div>
        <div className="flex flex-col gap-2">
          {custom.map((s) => (
            <div key={s.name} className="rounded-lg border border-slate-800 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-emerald-300">{s.name}</span>
                <span className="text-[10px] text-slate-600">{(s.content ?? "").length} chars</span>
                <button
                  type="button"
                  onClick={() => setEditing(editing === s.name ? null : s.name)}
                  className="ml-auto text-[11px] text-slate-400 hover:text-slate-200"
                >
                  {editing === s.name ? "close" : "edit"}
                </button>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((x) => x.name !== s.name))}
                  className="text-[11px] text-slate-500 hover:text-rose-300"
                >
                  remove
                </button>
              </div>
              <div className="mt-1.5">
                <RolePicker roles={s.roles ?? []} onChange={(r) => setRoles(s.name, r)} />
              </div>
              {editing === s.name && (
                <textarea
                  value={s.content ?? ""}
                  onChange={(e) =>
                    onChange(value.map((x) => (x.name === s.name ? { ...x, content: e.target.value } : x)))
                  }
                  rows={8}
                  spellCheck={false}
                  className="mt-2 w-full resize-y rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-200"
                />
              )}
            </div>
          ))}

          {draft ? (
            <div className="rounded-lg border border-slate-700 p-3">
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="skill-name"
                className="mb-2 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs outline-none focus:border-emerald-500"
              />
              <textarea
                value={draft.content}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                rows={6}
                spellCheck={false}
                placeholder="Markdown instructions every agent on this project must follow."
                className="w-full resize-y rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] outline-none focus:border-emerald-500"
              />
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDraft(null);
                    setErr(null);
                  }}
                  className="rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => addCustom(draft.name, draft.content)}
                  className="rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-slate-950 hover:bg-emerald-500"
                >
                  Add skill
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setDraft({ name: "", content: "" })}
              className="rounded-lg border border-dashed border-slate-700 py-2 text-xs text-slate-400 hover:border-slate-600 hover:text-slate-200"
            >
              + write a skill for this project
            </button>
          )}
        </div>
      </div>

      {err && <p className="text-xs text-rose-400">{err}</p>}
    </div>
  );
}
