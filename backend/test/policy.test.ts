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

  it("fails a task that is over its USD budget and has nothing acceptable to show", () => {
    const d = decide({ ...base, gatePassed: false, taskSpentUsd: 2.5 });
    expect(d.action).toBe("fail");
    expect(d.reason).toMatch(/task budget/);
    expect(d.budgetStop).toBe(true);
  });

  it("fails when the project budget is exhausted and the gate is red", () => {
    const d = decide({ ...base, gatePassed: false, projectSpentUsd: 30, projectBudgetUsd: 25 });
    expect(d.action).toBe("fail");
    expect(d.reason).toMatch(/project budget/);
  });

  it("treats projectBudgetUsd=0 as unlimited", () => {
    expect(decide({ ...base, projectSpentUsd: 999, projectBudgetUsd: 0 }).action).toBe("merge");
  });

  /**
   * The money is already spent by the time this function runs. Refusing to merge a result
   * the gate has already approved saves nothing and guarantees paying for the same work
   * again — on one real run that discarded four green results worth $24.10 and stalled the
   * project behind a task that had actually succeeded three times.
   */
  describe("a verified result is banked, whatever it cost", () => {
    it("merges a green gate even when the task is over its own cap", () => {
      const d = decide({ ...base, taskSpentUsd: 13.15, budgets: { ...budgets, maxUsdPerTask: 8 } });
      expect(d.action).toBe("merge");
      // …and says plainly that it went over, so the overspend is visible rather than hidden.
      expect(d.reason).toMatch(/over the task cap/);
      expect(d.budgetStop).toBeUndefined();
    });

    it("merges a green gate even when the whole project is over budget", () => {
      const d = decide({ ...base, projectSpentUsd: 500, projectBudgetUsd: 160 });
      expect(d.action).toBe("merge");
    });

    it("merges a green gate even past the attempt cap", () => {
      expect(decide({ ...base, attempts: 99 }).action).toBe("merge");
    });

    it("still refuses to buy ANOTHER attempt once over the cap", () => {
      // Same overspend, but nothing verified to bank: the cap does its job.
      const d = decide({
        ...base,
        outcome: "incomplete",
        gatePassed: null,
        taskSpentUsd: 13.15,
        budgets: { ...budgets, maxUsdPerTask: 8 },
      });
      expect(d.action).toBe("fail");
      expect(d.budgetStop).toBe(true);
    });

    it("does not merge a fatal run just because it was expensive", () => {
      const d = decide({ ...base, outcome: "fatal", gatePassed: null, taskSpentUsd: 13.15 });
      expect(d.action).not.toBe("merge");
    });
  });
});
