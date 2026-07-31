import { motion } from "framer-motion";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Credential, CredentialKind } from "../types";

const ROLES = ["planner", "backend", "frontend", "qa", "security", "validator"] as const;

/**
 * Credentials are write-only from here: you can add, scope and delete one, and see a
 * mask of it — the API has no endpoint that returns a stored value. Everything an agent
 * is granted is also scrubbed from that run's transcript, gate output and memory.
 */
export default function CredentialsPage() {
  const [params] = useSearchParams();
  const projectId = params.get("projectId") ?? undefined;

  const [items, setItems] = useState<Credential[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function reload() {
    try {
      setItems(await api.listCredentials(projectId));
      setError(null);
    } catch (e) {
      setItems([]);
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    void reload();
  }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <h1 className="mb-1 text-xl font-semibold">Credentials</h1>
      <p className="mb-6 text-sm text-slate-400">
        Given to agents as environment variables or an SSH key, scoped to a project and to roles.
        Values are encrypted at rest, never returned by the API, and redacted from transcripts,
        gate output and memory.
      </p>

      {error && (
        <div className="mb-6 rounded-lg border border-amber-700/50 bg-amber-500/10 p-4 text-sm text-amber-200">
          {error}
        </div>
      )}

      <NewCredential projectId={projectId} onSaved={reload} />

      <h2 className="mb-2 mt-8 text-sm font-medium text-slate-300">Stored</h2>
      {items?.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-slate-500">
          Nothing stored yet.
        </div>
      )}
      <div className="space-y-2">
        {items?.map((c) => (
          <motion.div
            key={c.id}
            layout
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/60 p-4"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm">{c.name}</span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-slate-400">
                  {c.kind}
                </span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                  {c.projectId ? "this project" : "all projects"}
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-500">
                <span className="font-mono">{c.hint}</span>
                {c.roles.length > 0 && <> · roles: {c.roles.join(", ")}</>}
                {c.lastUsedAt && <> · last used {new Date(c.lastUsedAt).toLocaleString()}</>}
                {c.description && <> · {c.description}</>}
              </div>
            </div>
            <button
              onClick={async () => {
                await api.deleteCredential(c.id);
                void reload();
              }}
              className="ml-4 shrink-0 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-rose-600 hover:text-rose-300"
            >
              Delete
            </button>
          </motion.div>
        ))}
      </div>
    </div>
  );
}

function NewCredential({ projectId, onSaved }: { projectId?: string; onSaved: () => void }) {
  const [name, setName] = useState("GITHUB_TOKEN");
  const [kind, setKind] = useState<CredentialKind>("env");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState("");
  const [roles, setRoles] = useState<string[]>([]);
  const [scoped, setScoped] = useState(Boolean(projectId));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      await api.createCredential({
        name,
        value,
        kind,
        description,
        roles,
        ...(scoped && projectId ? { projectId } : {}),
      });
      setValue("");
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <label className="mb-1 block text-xs text-slate-400">
            {kind === "env" ? "Environment variable name" : "Key name"}
          </label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm outline-none focus:border-emerald-500"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-slate-400">Kind</label>
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as CredentialKind)}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
          >
            <option value="env">env variable (token, URL…)</option>
            <option value="ssh">SSH key (path or key)</option>
          </select>
        </div>
      </div>

      <label className="mb-1 block text-xs text-slate-400">
        {kind === "env" ? "Value" : "Path to the key file, or paste the private key"}
      </label>
      <textarea
        value={value}
        onChange={(e) => setValue(e.target.value)}
        rows={kind === "ssh" ? 4 : 2}
        placeholder={kind === "ssh" ? "~/.ssh/id_ed25519" : "ghp_…"}
        className="mb-1 w-full resize-none rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs outline-none focus:border-emerald-500"
      />
      <p className="mb-4 text-[11px] leading-relaxed text-slate-500">
        {kind === "ssh"
          ? "A path is used as-is (the key never leaves your disk). Pasted key material is written to a 0600 file outside every repository for the duration of a run, then deleted. Git is pointed at it with GIT_SSH_COMMAND."
          : "Handed to the agent process as an environment variable. It is never written into the repository."}
      </p>

      <label className="mb-1 block text-xs text-slate-400">Note (optional)</label>
      <input
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="what it is for"
        className="mb-4 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
      />

      <div className="mb-4">
        <label className="mb-1 block text-xs text-slate-400">
          Roles that may use it <span className="text-slate-500">(none selected = every role)</span>
        </label>
        <div className="flex flex-wrap gap-2">
          {ROLES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRoles((cur) => (cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]))}
              className={`rounded-lg border px-2.5 py-1 text-xs ${
                roles.includes(r)
                  ? "border-emerald-500 bg-emerald-500/10 text-emerald-300"
                  : "border-slate-700 text-slate-400 hover:border-slate-600"
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {projectId && (
        <label className="mb-4 flex items-center gap-2 text-xs text-slate-400">
          <input type="checkbox" checked={scoped} onChange={(e) => setScoped(e.target.checked)} />
          Only for this project (otherwise available to all projects)
        </label>
      )}

      {err && <p className="mb-3 text-xs text-rose-400">{err}</p>}
      <button
        onClick={submit}
        disabled={busy || !name || !value}
        className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
      >
        {busy ? "Saving…" : "Save credential"}
      </button>
    </div>
  );
}
