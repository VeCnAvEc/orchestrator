import {
  Credential,
  CredentialKind,
  ModelRouting,
  Project,
  ProjectSkill,
  ProjectSkillInput,
  ProjectStats,
  Run,
  RunEvent,
  Task,
} from "./types";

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

  getStats: (projectId: string) => get<ProjectStats>(`/api/projects/${projectId}/stats`),

  /** Model routing per role and complexity tier — what a task will run on. */
  getModels: () => get<ModelRouting>("/api/models"),

  // ── Project skills (on top of each role's own) ────────────
  getProjectSkills: (projectId: string) => get<ProjectSkill[]>(`/api/projects/${projectId}/skills`),

  /** Replace the project's skill set; applies to the next agent run. */
  setProjectSkills: (projectId: string, skills: ProjectSkillInput[]) =>
    send<ProjectSkill[]>(`/api/projects/${projectId}/skills`, "PUT", { skills }),

  /** Bring a failed task back with a fresh allowance; blocked dependents come too. */
  async retryTask(taskId: string, moreUsd?: number): Promise<{ revived: number }> {
    return send(`/api/tasks/${taskId}/retry`, "POST", moreUsd === undefined ? {} : { moreUsd });
  },

  /** Change a task's complexity tier (1..6) live — recomputes its turn/money budget. */
  async setComplexity(taskId: string, complexity: number): Promise<Task> {
    return send<Task>(`/api/tasks/${taskId}/complexity`, "PATCH", { complexity });
  },

  /**
   * Clear a task from the "needs you" lane: the human did the external step. A pasted
   * credential is sealed into the project's credential store server-side.
   */
  async resolveTask(
    taskId: string,
    input: {
      note?: string;
      credential?: { name: string; value: string; kind?: "env" | "ssh" };
      /** Several at once — one external step often yields a key, a secret and a passphrase. */
      credentials?: { name: string; value: string; kind?: "env" | "ssh" }[];
    },
  ): Promise<{ task: Task; storedCredential: string | null; storedCredentials: string[] }> {
    return send(`/api/tasks/${taskId}/resolve`, "POST", input);
  },

  /** Ask the in-app assistant about a task (#6). */
  async askAssistant(taskId: string, message: string): Promise<{ answer: string }> {
    return send(`/api/tasks/${taskId}/assistant`, "POST", { message });
  },

  // ── Skills (agents/skills/*.md) ───────────────────────────
  async listSkills(): Promise<{ name: string; bytes: number; roles: string[] }[]> {
    return get("/api/skills");
  },
  async getSkill(name: string): Promise<{ name: string; content: string }> {
    return get(`/api/skills/${encodeURIComponent(name)}`);
  },
  async upsertSkill(name: string, content: string): Promise<{ name: string; content: string }> {
    return send(`/api/skills/${encodeURIComponent(name)}`, "PUT", { content });
  },
  async deleteSkill(name: string): Promise<void> {
    await fetch(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
  },

  /** Revive every failed task of a project. */
  async retryFailed(projectId: string, moreUsd?: number): Promise<{ revived: number }> {
    return send(`/api/projects/${projectId}/retry-failed`, "POST", moreUsd === undefined ? {} : { moreUsd });
  },

  /** Run the whole plan again (history kept). */
  async restartProject(projectId: string, moreUsd?: number): Promise<{ revived: number }> {
    return send(`/api/projects/${projectId}/restart`, "POST", moreUsd === undefined ? {} : { moreUsd });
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
  async setPolicy(projectId: string, policy: { allowPush?: boolean; budgetUsd?: number }): Promise<Project> {
    return send<Project>(`/api/projects/${projectId}/policy`, "PATCH", policy);
  },

  /** Raise (or lower) a project's money budget on the fly. */
  async setBudget(projectId: string, budgetUsd: number): Promise<Project> {
    return send<Project>(`/api/projects/${projectId}/policy`, "PATCH", { budgetUsd });
  },

  /** Delete a project for good (stops it, drops its data + repo). */
  async deleteProject(projectId: string): Promise<void> {
    await fetch(`/api/projects/${projectId}`, { method: "DELETE" });
  },

  async createProject(input: {
    name: string;
    spec: string;
    budgetUsd?: number;
    /** Absolute path of an existing clean git repo → brownfield/delta mode. */
    repoDir?: string;
    /** Skills this project's agents must follow, picked or written at intake. */
    skills?: ProjectSkillInput[];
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
