# 05. A run killed at the wall clock was recorded as free

**Status:** fixed in `dc77932`
**Found:** 2026-08-04, chasing a task that appeared never to start
**Cost:** 223M tokens invisible to every budget; one task bought six attempts on money
nothing could see

## What was observed

One task ran five attempts, each recorded as **0 turns, $0.00, outcome `incomplete`** — the
signature of an agent that never starts. Each attempt lasted **exactly ~25 minutes**:

```
att1  19:33:57 → 19:59:03
att2  20:13:34 → 20:38:39
att3  21:03:29 → 21:28:30
att4  21:47:28 → 22:12:38
att5  22:27:07 → 22:53:18
```

The transcript showed otherwise: real Bash calls, `npm run typecheck`, `npm run lint`. The
agent was working the whole time.

Across the run, **8 of 30 runs hit that wall**, and **9 runs consumed 223M tokens while
recording $0.00**.

## The cause

Two mechanisms compounding.

**The wall clock.** 25 minutes (`MAX_MINUTES_PER_RUN`) was set when successful runs averaged
well under it. Self-gating — telling agents to run the gate themselves before committing,
added the same night — makes runs legitimately longer, and the ceiling started binding.

**The accounting.** `costUsd` is read only from the stream's final `result` event
(`stream-parser.ts`). A killed CLI never emits one, so cost was zero. Tokens were already
being summed from intermediate messages; cost was not. So a killed run was, to every budget
and metric, **free** — which is why the money cap never stopped that task and it kept buying
attempts until the attempt cap did.

Under-counting is the dangerous direction to be wrong in.

## The fix

- `MAX_MINUTES_PER_RUN` 25 → 45, and `.env.example` matched.
- When the result event is missing but tokens were burned, cost is **estimated** from those
  tokens and list prices, priced by the model the stream names, and flagged `costEstimated`
  so anything shown to a human can say so. It never overrides a real `total_cost_usd`.

An estimate that is roughly right beats a zero that is confidently wrong. Four tests,
including that a real cost is never overridden and that zero consumption stays zero.
