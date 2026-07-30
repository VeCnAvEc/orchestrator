import { describe, expect, it } from "vitest";
import { decide, PolicyInput } from "../src/engine/policy";
import { Budgets } from "../src/engine/types";

const budgets: Budgets = {
  maxAttempts: 3,
  maxTurns: 40,
  maxUsdPerTask: 2,
  maxMinutesPerRun: 20,
};

const base: PolicyInput = {
  outcome: "ok",
  gatePassed: true,
  attempts: 1,
  budgets,
  taskSpentUsd: 0.1,
  projectSpentUsd: 0.1,
  projectBudgetUsd: 25,
};

describe("policy.decide", () => {
  it("merges on clean success + passing gate", () => {
    expect(decide(base).action).toBe("merge");
  });

  it("retries when the gate fails below the attempt cap", () => {
    const d = decide({ ...base, gatePassed: false, attempts: 1 });
    expect(d.action).toBe("retry");
    expect(d.delayMs).toBeGreaterThan(0);
  });

  it("fails when the gate keeps failing at the attempt cap", () => {
    const d = decide({ ...base, gatePassed: false, attempts: 3 });
    expect(d.action).toBe("fail");
    expect(d.reason).toMatch(/exhausted/);
  });

  it("escalates a fatal outcome", () => {
    expect(decide({ ...base, outcome: "fatal" }).action).toBe("escalate");
  });

  it("retries a retryable provider error", () => {
    expect(decide({ ...base, outcome: "retryable", gatePassed: null, attempts: 1 }).action).toBe("retry");
  });

  it("retries an incomplete (max-turns/timeout) run, then fails at cap", () => {
    expect(decide({ ...base, outcome: "incomplete", gatePassed: null, attempts: 1 }).action).toBe("retry");
    expect(decide({ ...base, outcome: "incomplete", gatePassed: null, attempts: 3 }).action).toBe("fail");
  });

  it("fails immediately when the task USD budget is exhausted", () => {
    const d = decide({ ...base, taskSpentUsd: 2.5 });
    expect(d.action).toBe("fail");
    expect(d.reason).toMatch(/task budget/);
  });

  it("fails when the project budget is exhausted", () => {
    const d = decide({ ...base, projectSpentUsd: 30, projectBudgetUsd: 25 });
    expect(d.action).toBe("fail");
    expect(d.reason).toMatch(/project budget/);
  });

  it("treats projectBudgetUsd=0 as unlimited", () => {
    expect(decide({ ...base, projectSpentUsd: 999, projectBudgetUsd: 0 }).action).toBe("merge");
  });
});
