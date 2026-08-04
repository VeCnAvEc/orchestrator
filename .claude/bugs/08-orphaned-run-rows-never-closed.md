# 08. Snapshot recovery reconciles tasks and forgets their runs

**Status:** open — cause established, **not fixed** (operator asked to understand it first)
**Found:** 2026-08-05, operator noticed two agents both labelled `#3` on one task, the earlier
one doing nothing
**Cost:** no lost work. It corrupts what the board and the metrics say, which is its own kind
of damage: 7 of 125 runs on this project are permanently "running".

## What was observed

On task `1c52f2bb` ("Bot CRUD, entitlement-validated config, start/stop"):

```
att1  failed   retryable    0t  $0.00   00:39:28 → 01:09:44
att2  failed   ok         176t  $12.17  01:43:33 → 02:26:13
att3  running  —            0t  $0.00   03:30:52 → —        ← dead
att3  running  —            0t  $0.00   20:07:35 → —        ← live
```

Two rows with the same attempt number, both `running`. The 03:30 one is from the moment the
API died with the previous session; the 20:07 one is today's live attempt. The frontend is
not wrong — it is faithfully rendering two rows that both claim to be running.

Project-wide: **9 runs stuck at `running`, 7 of them older than two hours** (so certainly
dead), spread over **6 tasks**.

## The cause

`planRecovery` (`backend/src/engine/reconcile.ts`) and its executor in
`orchestrator.service.ts` reconcile **tasks**. They never touch **runs**.

On boot, for each task left `running`, recovery prunes the worktree, patches the *task* back
to `queued`, and re-enqueues it. The `run` row that the dead process left behind — `status:
running`, `endedAt: null` — is never closed by anything, ever. The next attempt inserts a new
row, and because the interrupted attempt was deliberately discarded (attempts is not
incremented), the new row carries the **same attempt number**. Hence two `#3`.

A second, smaller defect sits right next to it: the log line

```
snapshot recovery: re-enqueued 3 task(s), reset 2 interrupted run(s)
```

counts **tasks** in the variable it prints as "runs". It has never reset a run.

## What it actually breaks

- **The board** shows phantom attempts that never progress, which is what surfaced it.
- **The metrics lie.** `runs.total` counts the orphans; `success` and `failed` do not — the
  project reported `121 total / 46 success / 68 failed`, and the missing 7 are exactly these.
  Anything that divides by run count (average cost per run, average turns) is skewed by rows
  that are all zeros.
- **`durationMs` is 0** on them, so "time inside agents" under-reports.

## The fix, when it is wanted

On boot, before re-enqueueing, close every run belonging to a recovered task that has
`endedAt is null`: set `status = killed` (the enum value already exists), stamp `endedAt`,
and note that it was interrupted by a restart. Then correct the log line to count what it
claims to count.

Two things to be careful about:

1. **Do not close runs by age alone.** A legitimately long run (the wall clock is now 45
   minutes) must not be marked killed because a restart happened elsewhere. Scope it to the
   tasks recovery is actually resetting.
2. **The 9 include 2 live ones.** Any backfill of the existing rows has to exclude runs whose
   task is genuinely running right now, or it will mark today's work dead.

A backfill for the rows already in the database is a separate, one-off step from the code
change, and should be done after it — otherwise the next restart recreates them.
