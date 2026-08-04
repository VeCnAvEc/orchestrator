# 02. A revive granted money that could not possibly help

**Status:** fixed in `fe05eb9`
**Found:** 2026-08-03, predicted before it happened and then confirmed
**Cost:** $3.75 and one wasted run, on the one task it was tried on

## What was observed

A task $5.15 over its cap was revived from the board with the standard $4 grant. Recorded at
the time as a prediction: *"its next attempt is certain to run, spend more, and fail on the
same check — expect roughly another $5-7 gone for nothing."*

It then ran 54 turns, spent $3.75, **passed all ten gate stages**, and failed on
`task budget exhausted ($16.8993 ≥ $12)`.

## The cause

`tierBudgets` computes the cap as `tier cap + boost`. Granting `+$4` to a task holding a $8
tier cap gives $12 — while the task had already spent $13.15. The new cap was *below what was
already spent*, so the very next post-run check failed it again by construction. The board
offered the button as though it could help.

## The fix

The grant is topped up to clear the existing overspend first, and the feedback says how much
of it went on covering the hole rather than buying work:

> `[revived by an operator — another $9.15 granted, of which $5.15 only covers what it had
> already overspent — its cap is now $17.15]`

Two tests: a task over its cap gets a cap strictly above what it has spent, and a task within
its cap gets exactly what was asked for and no message about overspend.
