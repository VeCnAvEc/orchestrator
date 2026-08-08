# Bugs

One file per bug, named `NN-short-slug.md`. Found by watching real runs, not by reading code
— which is why each one carries the evidence that produced it.

**The rule for this folder: the cause comes before the fix.** A bug written up as "X is
broken, changed Y" is worth very little later; a bug written up with what was observed, what
the mechanism turned out to be, and why the obvious fix was or was not the right one is worth
re-reading a month from now. Several entries here exist precisely because the obvious fix was
wrong.

## Format

```
# NN. One line saying what actually goes wrong

**Status:** open | fixed in <commit> | wontfix
**Found:** date, and what was being done at the time
**Cost:** what it actually cost — money, wall-clock, lost work

## What was observed
The symptom, with the numbers or log lines that showed it.

## The cause
The mechanism. Not "probably" — if it is a hypothesis, say so.

## The fix
What was changed and why that is the right level to change it. If it was not fixed, what
would have to be decided first.
```

## Index

| # | Bug | Status |
|---|---|---|
| [01](01-cap-discards-verified-work.md) | The money cap discarded work the gate had passed | fixed — `fe05eb9` |
| [02](02-revive-cannot-lift-its-own-cap.md) | A revive granted money that could not help | fixed — `fe05eb9` |
| [03](03-killed-daemon-deletes-live-worktree.md) | A new attempt deleted a live agent's checkout | fixed — `fe05eb9` |
| [04](04-worktree-decorator-drops-port-methods.md) | The worktree decorator dropped half the port | fixed — `933fbbe` |
| [05](05-killed-run-reports-no-cost.md) | A run killed at the wall clock was recorded as free | fixed — `dc77932` |
| [06](06-working-tree-emptied.md) | The project's working tree ends up emptied | mitigated — cause unknown |
| [07](07-test-stage-now-dominates-rejections.md) | `test` went from never failing to joint-largest | open |
| [08](08-orphaned-run-rows-never-closed.md) | Recovery reconciles tasks and forgets their runs | open |
| [09](09-cheap-attempts-never-trip-the-money-cap.md) | A mis-tiered task burns all six attempts, cheaply | fixed |
| [10](10-stale-task-snapshot-overwrites-operator-changes.md) | Escalation reverts an operator's tier change | fixed |
| [11](11-a-stop-consumes-an-attempt.md) | A stop burns an attempt on every task in flight | fixed |
| [12](12-gate-feedback-keeps-the-tail-and-throws-away-the-failure.md) | Gate feedback kept the passing tail, not the failure | fixed |
| [13](13-planning-money-is-never-charged.md) | The planner's run is charged to nobody | fixed |
| [14](14-worktree-removal-guts-the-shared-install.md) | Worktree teardown deletes node_modules through the junction | fixed |
| [15](15-a-single-run-can-blow-past-the-task-cap.md) | One run spent 78% past the task cap; nothing checks until it ends | open |
| [16](16-a-leaked-hold-burns-six-attempts-in-ninety-seconds.md) | A leaked hold made a task unrunnable; 6 attempts died in 91s | open |
| [17](17-the-gate-never-starts-the-application.md) | Every stage green, four reasons the app cannot boot | open |

Older items that predate this folder live in [`../NEXT-PHASE.md`](../NEXT-PHASE.md) — notably
**#15**, `writeScope` declared in the manifest and enforced nowhere, which is still open.
