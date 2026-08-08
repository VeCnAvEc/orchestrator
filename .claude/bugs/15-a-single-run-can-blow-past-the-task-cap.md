# 15. A single run can spend far past the task's money cap, because nothing checks until it ends

**Status:** open — the fix is a policy decision, not a mechanical one
**Found:** 2026-08-08, reading the two tasks the arbitrage run finished on
**Cost:** $48.84 spent against a $27.50 cap in one attempt — **78% over**, in a single run,
with no retries left afterwards. The task then failed and took one more with it as a cascade,
ending an otherwise-complete run at 60/62.

## What was observed

```
failed  T5 qa  a1  $48.84  Playwright e2e: refusal→accept paper fill; upgrade unlocks strategy
  [fail] task budget exhausted ($48.8367 ≥ $27.5)
  Gate failed at "committed" (exit 1): Uncommitted changes are left in the worktree: …
```

Note `a1`: **one** attempt. `maxAttempts` is 6. The task did not grind through its retries and
run out of money — it exceeded its entire tier budget inside its first run, and the hard
budget stop then failed it before it could have a second. The T5 tier allows 340 turns and 45
minutes, and 340 turns of Playwright work on a large monorepo costs a great deal more than
the $20 the tier's money cap names (this task carried a boost, hence $27.50).

The downstream security audit failed as `Blocked:` — a cascade, not a defect of its own.

## The cause

Money is checked in exactly two places, both of them **outside** the run:

- `execOneAttempt`, before dispatch — "is the project's budget already gone?"
- `decide()`, after the run has ended — "did this attempt push the task over its cap?"

The driver bounds a run by `--max-turns` and by a wall-clock `SIGKILL`
(`claude-driver.ts`), and by nothing else. There is no cost ceiling in the loop, so whatever
a run spends between those two checkpoints is spent before anyone looks. The tier's
`maxUsdPerTask` is therefore not a cap on a run at all — it is a cap on *starting another
one*, which is a different and much weaker promise than the name makes.

The two limits are also not calibrated against each other. Turns and money are set per tier
in `complexity.ts` from measurements of the arbitrage run, but independently: T5 gets 340
turns and $20. Nothing checks that 340 turns of an expensive role on an expensive model can
be bought for $20 — here it could not, by more than double.

## What would have to be decided before fixing it

The machinery is already there. `stream-parser.ts` reads incremental `usage` off every
assistant message, and the same file already carries a price table it uses to estimate the
cost of a run that was killed. Summing that live and stopping at a ceiling is a small change.

**Stopping is the part that is not obvious.** [Bug 01](01-cap-discards-verified-work.md) is
the standing lesson here: money already spent cannot be un-spent, and throwing away the work
it bought means paying for the same work twice. A run killed at $27.50 has still cost $27.50,
and it dies mid-edit — worse than the current behaviour, which at least lets the run finish,
commit, and be gated. This particular run failed at `committed` with a worktree full of
uncommitted changes; killing it earlier would have produced strictly less.

So the options, in the order I would try them:

1. **Warn, don't kill.** Emit an event the moment a run crosses its cap and surface it on the
   board. Costs nothing, ends the silence, and tells us how often this happens before we
   design around it. Also worth logging when a run's *projected* spend at its current burn
   rate would exceed the cap — that is the actionable moment.
2. **Give the agent the number.** The prompt already tells it what it may spend; it does not
   tell it what it has spent. "You are at $24 of $27.50 — commit what you have now" is a
   softer stop than SIGKILL, and it lands the work on the branch where it survives.
3. **A hard ceiling, generously above the cap** (say 1.5×), purely as a runaway backstop —
   not as the routine limiter. At that point the run is not going to produce a gateable result
   anyway.

Calibrating turns against money per tier is a separate, cheaper fix and probably worth doing
first: if 340 turns cannot be bought for $20, one of those two numbers is wrong.

## Not fixed here

Deliberately. Every option above changes what happens to real money on a live run, and the
cheapest one (warn) is the only one I would ship without a decision from the operator.
