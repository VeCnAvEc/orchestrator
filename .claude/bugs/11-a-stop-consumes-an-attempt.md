# 11. Stopping the project burns an attempt on every task in flight

**Status:** fixed — the stop branch no longer consumes the attempt
**Found:** 2026-08-05, stopping the arbitrage run to restart the API for the bug 10 fix
**Cost:** $3.86 in this instance, and one of the last two attempts of a task already at 5/6

## What was observed

Two tasks were running. `stop` was issued so the API could be restarted safely. Both came
back parked, as designed — but with their attempt counters incremented:

```
Execution worker    att0 → att1   incomplete   0 turns   $2.77
Settings (web)      att4 → att5   incomplete   0 turns   $1.09
```

Zero turns on both: the abort landed before the agent produced anything. `Settings` was
already at attempt 4 of a 6 cap and in the exact bug 09 failure shape (three prior attempts
cut off at 101 turns). It now has one attempt left, and it lost the other one to an operator
action that had nothing to do with the task.

I also initially read the drained board as "both attempts landed cleanly, nothing was
killed." They had not landed — they were aborted. The tell was in the run rows, not the task
statuses, which is worth remembering: a parked task and a completed task look the same from
the board.

## The cause

`maxAttempts` and the operator stop were treated as the same kind of event. The stop branch
parks the task and writes `attempts: attempt`, the number of the attempt that was just
aborted.

But the attempt cap answers a specific question — *has this task now failed N times on its
own merits?* — and an operator stopping the project is not evidence about the work. The two
were conflated because both arrive at the same place in the code: a run that did not reach a
merge. The branch is kept and the next attempt resumes on top of whatever was committed, so
the system already treats a stop as "not the task's fault" in every respect except the one
counter that decides whether the task gets to live.

The compounding is what makes it sharp rather than cosmetic. A stop is most likely during
trouble — an operator restarts the API because something is wrong — and a task in the bug 09
shape is exactly the task most likely to still be running when they do. So the tasks nearest
their cap are the ones most exposed to losing an attempt to it.

## The fix

```ts
attempts: Math.max(0, attempt - 1),
```

The run row keeps its cost and telemetry — the money was really spent and must stay visible;
only the *judgement* counter is left alone. That is the right level: it separates "what this
cost" from "how many chances this task has had", which were never the same quantity.

## Fixes considered and not taken

1. **Do not charge the cost either.** Wrong — the tokens were spent. Hiding that would make
   project spend disagree with reality, which is a much worse property than a slightly
   generous attempt counter.
2. **A distinct `aborted` outcome instead of `incomplete`.** Cleaner in principle and
   probably right later; it would also let the retry prompt stop telling an aborted agent its
   run was "cut off (turns/timeout)", which is misleading — it was neither. Larger change
   than the counter, and the counter is what was actually costing tasks.

Related: [09](09-cheap-attempts-never-trip-the-money-cap.md) — a task in that shape is the
one most likely to be hit by this.
