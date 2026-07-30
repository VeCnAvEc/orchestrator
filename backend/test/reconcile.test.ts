import { describe, expect, it } from "vitest";
import { TaskStatus } from "../src/entities/enums";
import { planRecovery } from "../src/engine/reconcile";
import { DagTask } from "../src/engine/types";

const t = (id: string, status: TaskStatus): DagTask => ({ id, deps: [], status });

describe("planRecovery (snapshot recovery)", () => {
  it("resets running tasks and re-enqueues them", () => {
    const plan = planRecovery([t("a", TaskStatus.Running)]);
    expect(plan.resetFromRunning).toEqual(["a"]);
    expect(plan.requeue).toEqual(["a"]);
  });

  it("re-enqueues queued tasks without resetting", () => {
    const plan = planRecovery([t("b", TaskStatus.Queued)]);
    expect(plan.requeue).toEqual(["b"]);
    expect(plan.resetFromRunning).toEqual([]);
  });

  it("leaves planned and terminal tasks alone", () => {
    const plan = planRecovery([
      t("p", TaskStatus.Planned),
      t("d", TaskStatus.Done),
      t("f", TaskStatus.Failed),
    ]);
    expect(plan.requeue).toEqual([]);
    expect(plan.resetFromRunning).toEqual([]);
  });

  it("handles a mixed snapshot", () => {
    const plan = planRecovery([
      t("run", TaskStatus.Running),
      t("q", TaskStatus.Queued),
      t("plan", TaskStatus.Planned),
      t("done", TaskStatus.Done),
    ]);
    expect(plan.requeue.sort()).toEqual(["q", "run"]);
    expect(plan.resetFromRunning).toEqual(["run"]);
  });
});
