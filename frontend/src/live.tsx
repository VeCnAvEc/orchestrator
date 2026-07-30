import {
  createContext,
  useCallback as useCb,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { io, Socket } from "socket.io-client";
import { api } from "./api";
import { Project, Run, RunEvent, StoreEvent, Task } from "./types";

interface LiveState {
  connected: boolean;
  projects: Record<string, Project>;
  tasks: Record<string, Task>;
  runs: Record<string, Run>;
  events: Record<string, RunEvent[]>;
}

interface LiveApi extends LiveState {
  ensureProjects: () => void;
  ensureTasks: (projectId: string) => void;
  ensureRuns: (taskId: string) => void;
  ensureEvents: (runId: string) => void;
}

const Ctx = createContext<LiveApi | null>(null);

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<LiveState>({
    connected: false,
    projects: {},
    tasks: {},
    runs: {},
    events: {},
  });
  const socketRef = useRef<Socket | null>(null);

  // Apply a server StoreEvent into local state.
  const apply = useCb((e: StoreEvent) => {
    setState((s) => {
      switch (e.kind) {
        case "project.updated":
          return { ...s, projects: { ...s.projects, [e.project.id]: e.project } };
        case "task.updated":
          return { ...s, tasks: { ...s.tasks, [e.task.id]: e.task } };
        case "run.updated":
          return { ...s, runs: { ...s.runs, [e.run.id]: e.run } };
        case "run.event": {
          const prev = s.events[e.runId] ?? [];
          if (prev.some((x) => x.seq === e.event.seq)) return s;
          return { ...s, events: { ...s.events, [e.runId]: [...prev, e.event] } };
        }
        default:
          return s;
      }
    });
  }, []);

  useEffect(() => {
    const socket = io({ path: "/socket.io" });
    socketRef.current = socket;
    socket.on("connect", () => setState((s) => ({ ...s, connected: true })));
    socket.on("disconnect", () => setState((s) => ({ ...s, connected: false })));
    socket.on("store", (e: StoreEvent) => apply(e));
    return () => {
      socket.close();
    };
  }, [apply]);

  const mergeProjects = useCb((list: Project[]) => {
    setState((s) => {
      const projects = { ...s.projects };
      for (const p of list) projects[p.id] = p;
      return { ...s, projects };
    });
  }, []);
  const mergeTasks = useCb((list: Task[]) => {
    setState((s) => {
      const tasks = { ...s.tasks };
      for (const t of list) tasks[t.id] = t;
      return { ...s, tasks };
    });
  }, []);
  const mergeRuns = useCb((list: Run[]) => {
    setState((s) => {
      const runs = { ...s.runs };
      for (const r of list) runs[r.id] = r;
      return { ...s, runs };
    });
  }, []);
  const mergeEvents = useCb((runId: string, list: RunEvent[]) => {
    setState((s) => ({ ...s, events: { ...s.events, [runId]: list } }));
  }, []);

  const ensureProjects = useCb(() => {
    api.listProjects().then(mergeProjects).catch(() => {});
  }, [mergeProjects]);
  const ensureTasks = useCb((projectId: string) => {
    api.getProject(projectId).then((p) => mergeProjects([p])).catch(() => {});
    api.getTasks(projectId).then(mergeTasks).catch(() => {});
  }, [mergeProjects, mergeTasks]);
  const ensureRuns = useCb((taskId: string) => {
    api.getTask(taskId).then((t) => mergeTasks([t])).catch(() => {});
    api.getRuns(taskId).then(mergeRuns).catch(() => {});
  }, [mergeTasks, mergeRuns]);
  const ensureEvents = useCb((runId: string) => {
    api.getEvents(runId).then((list) => mergeEvents(runId, list)).catch(() => {});
  }, [mergeEvents]);

  const value = useMemo<LiveApi>(
    () => ({ ...state, ensureProjects, ensureTasks, ensureRuns, ensureEvents }),
    [state, ensureProjects, ensureTasks, ensureRuns, ensureEvents],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLive(): LiveApi {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useLive must be used within LiveProvider");
  return ctx;
}
