import { describe, expect, it } from "vitest";
import { TaskStatus } from "../src/entities/enums";
import {
  blockedTasks,
  computeProgress,
  findCycle,
  isSettled,
  readyTasks,
  topoOrder,
} from "../src/engine/dag";
import { DagTask } from "../src/engine/types";

const t = (id: string, deps: string[], status = TaskStatus.Planned): DagTask => ({
  id,
  deps,
  status,
});

describe("findCycle / topoOrder", () => {
  it("returns no cycle for a DAG and orders deps first", () => {
    const tasks = [t("a", []), t("b", ["a"]), t("c", ["a", "b"])];
    expect(findCycle(tasks)).toEqual([]);
    const order = topoOrder(tasks);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
  });

  it("detects a cycle", () => {
    const tasks = [t("a", ["c"]), t("b", ["a"]), t("c", ["b"])];
    expect(findCycle(tasks).length).toBeGreaterThan(0);
    expect(() => topoOrder(tasks)).toThrow(/cycle/);
  });

  it("ignores dangling deps (validated elsewhere)", () => {
    expect(findCycle([t("a", ["ghost"])])).toEqual([]);
  });
});

describe("readyTasks", () => {
  it("is ready only when all deps are Done", () => {
    const tasks = [
      t("a", [], TaskStatus.Done),
      t("b", ["a"]),
      t("c", ["b"]),
    ];
    expect(readyTasks(tasks).map((x) => x.id)).toEqual(["b"]);
  });

  it("excludes running/done/failed tasks", () => {
    const tasks = [
      t("a", [], TaskStatus.Running),
      t("b", [], TaskStatus.Done),
      t("c", [], TaskStatus.Failed),
      t("d", []),
    ];
    expect(readyTasks(tasks).map((x) => x.id)).toEqual(["d"]);
  });
});

describe("blockedTasks", () => {
  it("flags tasks that transitively depend on a failed task", () => {
    const tasks = [
      t("a", [], TaskStatus.Failed),
      t("b", ["a"]),
      t("c", ["b"]),
      t("d", []),
    ];
    expect(blockedTasks(tasks).map((x) => x.id).sort()).toEqual(["b", "c"]);
  });
});

describe("computeProgress / isSettled", () => {
  it("computes done fraction", () => {
    const tasks = [
      t("a", [], TaskStatus.Done),
      t("b", [], TaskStatus.Done),
      t("c", []),
      t("d", []),
    ];
    expect(computeProgress(tasks)).toBe(0.5);
    expect(isSettled(tasks)).toBe(false);
  });

  it("settled when all terminal", () => {
    expect(
      isSettled([t("a", [], TaskStatus.Done), t("b", [], TaskStatus.Failed)]),
    ).toBe(true);
    expect(computeProgress([])).toBe(0);
  });
});
