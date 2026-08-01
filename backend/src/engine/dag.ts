import { TaskStatus } from "../entities/enums";
import { DagTask } from "./types";

/**
 * DAG utilities for the task graph. Pure functions — no IO — so they are trivially
 * testable and used by both the planner (validation) and the supervisor (scheduling).
 */

/** A dependency cycle, as the list of task ids involved (empty array = no cycle). */
export function findCycle(tasks: DagTask[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 0 | 1 | 2>(); // 0=unseen 1=on-stack 2=done
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    const s = state.get(id) ?? 0;
    if (s === 1) {
      // Back-edge → cycle. Slice the stack from the first occurrence of id.
      return stack.slice(stack.indexOf(id));
    }
    if (s === 2) return null;
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.deps ?? []) {
      if (!byId.has(dep)) continue; // dangling dep handled by validatePlan
      const cyc = visit(dep);
      if (cyc) return cyc;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const t of tasks) {
    const cyc = visit(t.id);
    if (cyc) return cyc;
  }
  return [];
}

/** Topological order (dependencies before dependents). Throws on a cycle. */
export function topoOrder(tasks: DagTask[]): string[] {
  const cyc = findCycle(tasks);
  if (cyc.length) throw new Error(`cycle in task graph: ${cyc.join(" -> ")}`);

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const order: string[] = [];
  const done = new Set<string>();

  const visit = (id: string): void => {
    if (done.has(id)) return;
    for (const dep of byId.get(id)?.deps ?? []) {
      if (byId.has(dep)) visit(dep);
    }
    done.add(id);
    order.push(id);
  };
  for (const t of tasks) visit(t.id);
  return order;
}

const TERMINAL = new Set<TaskStatus>([TaskStatus.Done, TaskStatus.Failed]);

/**
 * Tasks that are ready to run: still pending, and every dependency is Done.
 * A task blocked by a Failed dependency is NOT ready (it can never satisfy its dep)
 * — the supervisor surfaces those as blocked.
 */
export function readyTasks(tasks: DagTask[]): DagTask[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks
    .filter((t) => {
      if (t.status !== TaskStatus.Planned && t.status !== TaskStatus.Queued) {
        return false;
      }
      return t.deps.every((d) => byId.get(d)?.status === TaskStatus.Done);
    })
    // Lower priority number runs first; tasks without a priority keep their natural order.
    .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER));
}

/** Tasks that can never run because a dependency (transitively) failed. */
export function blockedTasks(tasks: DagTask[]): DagTask[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const failedMemo = new Map<string, boolean>();

  const dependsOnFailed = (id: string, seen = new Set<string>()): boolean => {
    if (failedMemo.has(id)) return failedMemo.get(id)!;
    if (seen.has(id)) return false;
    seen.add(id);
    const t = byId.get(id);
    if (!t) return false;
    const bad = t.deps.some((d) => {
      const dep = byId.get(d);
      if (!dep) return false;
      return dep.status === TaskStatus.Failed || dependsOnFailed(d, seen);
    });
    failedMemo.set(id, bad);
    return bad;
  };

  return tasks.filter(
    (t) => !TERMINAL.has(t.status) && dependsOnFailed(t.id),
  );
}

/** Fraction of tasks in a terminal-done state (progress bar). */
export function computeProgress(tasks: DagTask[]): number {
  if (tasks.length === 0) return 0;
  const done = tasks.filter((t) => t.status === TaskStatus.Done).length;
  return done / tasks.length;
}

/** Whether the whole plan has settled (every task Done or Failed). */
export function isSettled(tasks: DagTask[]): boolean {
  return tasks.every((t) => TERMINAL.has(t.status));
}
