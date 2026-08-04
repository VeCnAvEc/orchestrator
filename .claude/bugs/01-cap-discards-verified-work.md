# 01. The money cap discarded work the gate had already passed

**Status:** fixed in `fe05eb9`
**Found:** 2026-08-03, watching the arbitrage run overnight
**Cost:** $24.10 of finished, verified work thrown away across four attempts; the project
stalled for hours behind a task that had in fact succeeded three times

## What was observed

Three tasks failed with `task budget exhausted`. Every one of them had an attempt that ran to
completion and passed **all ten gate stages**:

| task | the attempt that passed | total spent | verdict |
|---|---|---|---|
| EVM chain adapter (viem) | $7.38, all green | $13.15 | failed on cap |
| apps/api (NestJS scaffold, 27 files, +7 646) | $6.32, all green | $14.38 | failed on cap |
| EVM chain adapter, revived | $3.75, all green | $16.90 | failed on cap |
| arb-cli NDJSON binary | $6.65, all green | $10.55 | failed on cap |

Their branches were never merged. 38 further tasks failed as casualties of the cascade.

## The cause

`decide()` in `backend/src/engine/policy.ts` checked the caps **above** the gate verdict:

```
// 1. Hard budget stops — these override everything (cost is non-negotiable).
if (taskSpentUsd >= budgets.maxUsdPerTask) return { action: "fail", … }
…
// 3. Clean success → the gate is the arbiter.
if (outcome === "ok") { if (gatePassed === true) return { action: "merge", … } }
```

The comment is the error. Cost *is* non-negotiable before work is bought — but `decide()`
runs **after** the money is spent. At that point refusing to merge saves nothing: it discards
the result and guarantees the same work will be bought again.

## The fix

A verified result is banked first, whatever it cost, and says so when it went over. The caps
still stop the *next* attempt and still fail a task with nothing acceptable to show — that
case is a red gate, which is what a cap is for.

Two existing tests encoded the old behaviour (they asserted `fail` on a green gate over cap)
and were rewritten to use a red gate. Five new tests pin the fixed contract, including that a
fatal run is not merged just because it was expensive.
