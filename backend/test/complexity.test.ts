import { describe, expect, it } from "vitest";
import {
  asComplexity,
  DEFAULT_COMPLEXITY,
  estimateProjectCostUsd,
  nextTier,
  tierBudgets,
  TIERS,
} from "../src/engine/complexity";
import { Budgets } from "../src/engine/types";

const base: Budgets = { maxAttempts: 6, maxTurns: 80, maxUsdPerTask: 8, maxMinutesPerRun: 25 };

describe("complexity tiers", () => {
  it("coerces junk to the default tier and keeps valid tiers", () => {
    expect(asComplexity(4)).toBe(4);
    expect(asComplexity("5")).toBe(5);
    expect(asComplexity(0)).toBe(DEFAULT_COMPLEXITY);
    expect(asComplexity(7)).toBe(DEFAULT_COMPLEXITY);
    expect(asComplexity("hard")).toBe(DEFAULT_COMPLEXITY);
    expect(asComplexity(2.5)).toBe(DEFAULT_COMPLEXITY);
  });

  it("scales BOTH turns and money with the tier", () => {
    const trivial = tierBudgets(1, base);
    const complex = tierBudgets(5, base);
    expect(complex.maxTurns).toBeGreaterThan(trivial.maxTurns);
    expect(complex.maxUsdPerTask).toBeGreaterThan(trivial.maxUsdPerTask);
    // Tier drives turns/money; the other caps are untouched.
    expect(complex.maxAttempts).toBe(base.maxAttempts);
    expect(tierBudgets(3, base).maxUsdPerTask).toBe(TIERS[3].maxUsdPerTask);
  });

  it("adds a human boost on top of the tier money cap", () => {
    expect(tierBudgets(3, base, 10).maxUsdPerTask).toBe(TIERS[3].maxUsdPerTask + 10);
  });

  it("escalates to the next tier and clamps at the top", () => {
    expect(nextTier(3)).toBe(4);
    expect(nextTier(6)).toBe(6);
  });

  it("estimates a project's worst-case cost as the sum of tier caps", () => {
    // one of each tier
    const all = [1, 2, 3, 4, 5, 6] as const;
    const expected = all.reduce((s, c) => s + TIERS[c].maxUsdPerTask, 0);
    expect(estimateProjectCostUsd([...all])).toBe(expected);
    expect(estimateProjectCostUsd([3, 3, 3])).toBe(TIERS[3].maxUsdPerTask * 3);
  });
});
