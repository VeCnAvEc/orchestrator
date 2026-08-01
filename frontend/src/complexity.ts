import type { Task } from "./types";

/**
 * Complexity tiers, mirrored from the backend (engine/complexity.ts) for labels and the
 * client-side worst-case cost estimate. Keep the dollar caps in sync with the backend.
 */
export interface Tier {
  tier: number;
  name: string;
  maxUsd: number;
  maxTurns: number;
}

export const TIERS: Tier[] = [
  { tier: 1, name: "trivial", maxUsd: 2, maxTurns: 40 },
  { tier: 2, name: "small", maxUsd: 4, maxTurns: 70 },
  { tier: 3, name: "moderate", maxUsd: 8, maxTurns: 120 },
  { tier: 4, name: "large", maxUsd: 16, maxTurns: 200 },
  { tier: 5, name: "complex", maxUsd: 28, maxTurns: 320 },
  { tier: 6, name: "very complex", maxUsd: 44, maxTurns: 450 },
];

export function tier(complexity: number): Tier {
  return TIERS.find((t) => t.tier === complexity) ?? TIERS[2];
}

/** Worst-case project cost: sum of each task's tier money cap. */
export function worstCaseUsd(tasks: Task[]): number {
  return tasks.reduce((sum, t) => sum + tier(t.complexity).maxUsd, 0);
}
