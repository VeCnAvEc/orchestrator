import { Budgets } from "./types";

/**
 * Complexity tiers — the single source of truth that turns a planner-assigned difficulty
 * into concrete per-task limits (money AND turns) and a reproducible cost estimate.
 *
 * Three levels (simple/medium/hard) were too coarse to budget with, so the scale is six
 * tiers, each mapped to a fixed dollar cap and turn budget. The dollar caps are what the
 * honest project estimate sums — a fixed tier→dollar map means the planner cannot lowball
 * the cost by wording, it can only pick the tier. Turns scale with the tier too: in the
 * Dota run both the migration and the routing task were turn-bound at a flat 80 and had to
 * resume across costly attempts; a bigger task now gets the turns to finish in one run.
 */
export type Complexity = 1 | 2 | 3 | 4 | 5 | 6;

export interface TierSpec {
  tier: Complexity;
  name: string;
  /** Hard per-task money cap for this tier (micro-USD is derived at use sites). */
  maxUsdPerTask: number;
  /** Per-run agent turn budget for this tier. */
  maxTurns: number;
}

/**
 * Sized from a real 62-task run (Cross-Venue Arbitrage Desk, $116.79, 55 runs), not from
 * guesswork. Two things that run measured, and both are reflected here:
 *
 * **Turns were the binding constraint, money was not.** Merged tasks finished well inside
 * their money caps (T3 averaged $4.02 of $8, T4 $6.69 of $16) — but they pressed right up
 * against the turn ceiling: T3 peaked at 115 of 120, T2 at 64 of 70. A run cut off at the
 * ceiling has already been paid for and produces nothing the gate can even look at, and
 * then a whole fresh run is bought to redo it. Letting a run finish is cheaper than
 * re-buying it, so T2 and T3 get room; the money cap remains the real limiter.
 *
 * **The upper tiers were pure runaway headroom.** Nothing came near $16, let alone $44,
 * and those numbers only inflated the worst-case estimate the planner is told about (that
 * run: $502 against a $160 budget, which is noise, not a warning). Trimmed to roughly 1.3×
 * the worst observed cost of the tier below plus room to grow.
 */
export const TIERS: Record<Complexity, TierSpec> = {
  1: { tier: 1, name: "trivial", maxUsdPerTask: 2, maxTurns: 40 },
  2: { tier: 2, name: "small", maxUsdPerTask: 4, maxTurns: 100 },
  3: { tier: 3, name: "moderate", maxUsdPerTask: 8, maxTurns: 180 },
  4: { tier: 4, name: "large", maxUsdPerTask: 12, maxTurns: 240 },
  5: { tier: 5, name: "complex", maxUsdPerTask: 20, maxTurns: 340 },
  6: { tier: 6, name: "very_complex", maxUsdPerTask: 32, maxTurns: 450 },
};

/** The tier a task gets when the planner does not (or cannot) assign one. */
export const DEFAULT_COMPLEXITY: Complexity = 3;
export const MIN_COMPLEXITY: Complexity = 1;
export const MAX_COMPLEXITY: Complexity = 6;

/** Coerce any input into a valid tier, falling back to the default. */
export function asComplexity(v: unknown): Complexity {
  const n = typeof v === "number" ? v : Number(v);
  if (Number.isInteger(n) && n >= MIN_COMPLEXITY && n <= MAX_COMPLEXITY) return n as Complexity;
  return DEFAULT_COMPLEXITY;
}

export function tierSpec(c: Complexity): TierSpec {
  return TIERS[c] ?? TIERS[DEFAULT_COMPLEXITY];
}

/** The next tier up (for auto-escalation), clamped at the top. */
export function nextTier(c: Complexity): Complexity {
  return (Math.min(MAX_COMPLEXITY, c + 1) as Complexity);
}

/**
 * Apply a tier's caps to a base Budgets. maxTurns and maxUsdPerTask come from the tier;
 * maxAttempts and maxMinutesPerRun stay as configured. A human boost (extra dollars granted
 * on revive) is added on top of the tier's money cap.
 */
export function tierBudgets(c: Complexity, base: Budgets, boostUsd = 0): Budgets {
  const t = tierSpec(c);
  return {
    ...base,
    maxTurns: t.maxTurns,
    maxUsdPerTask: t.maxUsdPerTask + boostUsd,
  };
}

/**
 * Honest, strict worst-case estimate: the sum of every task's tier money cap. It is an
 * upper bound (each task could cost up to its cap), reported so we can compare it to the
 * project budget up front — a warning, never a throttle.
 */
export function estimateProjectCostUsd(complexities: Complexity[]): number {
  return complexities.reduce((sum, c) => sum + tierSpec(c).maxUsdPerTask, 0);
}
