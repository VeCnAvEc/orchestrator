import { Project, Run, RunEvent, Task } from "./types";

/** Typed API client. URLs are relative — Vite proxies /api to the NestJS backend. */

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json() as Promise<T>;
}

export const api = {
  listProjects: () => get<Project[]>("/api/projects"),
  getProject: (id: string) => get<Project>(`/api/projects/${id}`),
  getTasks: (projectId: string) => get<Task[]>(`/api/projects/${projectId}/tasks`),
  getTask: (id: string) => get<Task>(`/api/tasks/${id}`),
  getRuns: (taskId: string) => get<Run[]>(`/api/tasks/${taskId}/runs`),
  getEvents: (runId: string) => get<RunEvent[]>(`/api/runs/${runId}/events`),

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
