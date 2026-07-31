import { Credential, CredentialKind, Project, Run, RunEvent, Task } from "./types";

/** Typed API client. URLs are relative — Vite proxies /api to the NestJS backend. */

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await message(res, url));
  return res.json() as Promise<T>;
}

/** The API answers errors as JSON `{message}` — surface that, not just the status. */
async function message(res: Response, url: string): Promise<string> {
  const body = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(body) as { message?: string | string[] };
    const m = Array.isArray(parsed.message) ? parsed.message.join("; ") : parsed.message;
    if (m) return m;
  } catch {
    /* not JSON */
  }
  return `${res.status} ${res.statusText} for ${url}`;
}

async function send<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(await message(res, url));
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  listProjects: () => get<Project[]>("/api/projects"),
  getProject: (id: string) => get<Project>(`/api/projects/${id}`),
  getTasks: (projectId: string) => get<Task[]>(`/api/projects/${projectId}/tasks`),
  getTask: (id: string) => get<Task>(`/api/tasks/${id}`),
  getRuns: (taskId: string) => get<Run[]>(`/api/tasks/${taskId}/runs`),
  getEvents: (runId: string) => get<RunEvent[]>(`/api/runs/${runId}/events`),

  listCredentials: (projectId?: string) =>
    get<Credential[]>(`/api/credentials${projectId ? `?projectId=${projectId}` : ""}`),

  async createCredential(input: {
    name: string;
    value: string;
    kind: CredentialKind;
    description?: string;
    roles?: string[];
    projectId?: string;
  }): Promise<Credential> {
    return send<Credential>("/api/credentials", "POST", input);
  },

  async deleteCredential(id: string): Promise<void> {
    await send(`/api/credentials/${id}`, "DELETE");
  },

  /** Stop a project: no new dispatch, running agents are killed. */
  async stopProject(id: string): Promise<Project> {
    return send<Project>(`/api/projects/${id}/stop`, "POST");
  },

  /** Resume a stopped project; cut-off tasks continue from their branch. */
  async resumeProject(id: string): Promise<Project> {
    return send<Project>(`/api/projects/${id}/resume`, "POST");
  },

  /** Project policy — today: whether agents may push. */
  async setPolicy(projectId: string, policy: { allowPush?: boolean }): Promise<Project> {
    return send<Project>(`/api/projects/${projectId}/policy`, "PATCH", policy);
  },

  async createProject(input: {
    name: string;
    spec: string;
    budgetUsd?: number;
    /** Absolute path of an existing clean git repo → brownfield/delta mode. */
    repoDir?: string;
  }): Promise<Project> {
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`create project failed: ${res.status} ${body}`);
    }
    return res.json() as Promise<Project>;
  },
};
