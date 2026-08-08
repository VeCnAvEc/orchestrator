# 16. A leaked worktree hold makes a task unrunnable, and six attempts die in 91 seconds

**Status:** open — diagnosed live, fix not written yet
**Found:** 2026-08-09 01:23, minutes after the operator revived the last two arbitrage tasks
and the daemon was restarted.
**Cost:** both revived tasks dead. The e2e task burned attempts 1→6 in 91 seconds at $0.00
each and failed on the retry count; the security audit failed behind it as a cascade. The
revive itself — an operator decision and a raised budget — bought nothing.

## What was observed

```
 run a1 failed retryable $0.00 20:23:08
 run a2 failed retryable $0.00 20:23:14
 run a3 failed retryable $0.00 20:23:36
 run a4 failed retryable $0.00 20:23:45
 run a5 failed retryable $0.00 20:24:04
 run a6 failed retryable $0.00 20:24:37
[fail] retryable provider error; retries exhausted (6/6)
```

Every one of them the same error, before any agent started:

```
git worktree add …\bos-wt-i9wDrF\13fc06e3… task/13fc06e3… failed (128):
fatal: 'task/13fc06e3…' is already used by worktree at
       'C:/Users/panko/AppData/Local/Temp/bos-wt-zCkhLW/13fc06e3…'
```

That old worktree is still registered and still on disk. `createWorktree` has a self-heal
loop for exactly this — remove any worktree of this task before adding a new one — and it
skipped it, because of the one guard in front of it: `if (await worktreeIsLive(p)) continue;`.

The marker said the checkout was live. It was being refreshed, every 30 seconds, on the dot:

```
17524 1786220745696   01:25:53
17524 1786220775697   01:26:23
17524 1786220805697   01:26:53
17524 1786220895698   01:28:20
```

PID 17524 is **the running orchestrator itself** — restarted at 01:22:33, after the attempt
that created that worktree was already over. A `holdWorktree` interval from a finished
attempt is still ticking inside the daemon and re-claiming a checkout nobody is using.

## The cause

Two defects stacked, and either one alone would have been survivable.

**1. A hold can outlive its attempt.** `holdWorktree` starts a 30s interval and hands back a
release function. `executeTask` releases it on both the success and the throw path, so the
leak is somewhere the attempt does not own — the exact line is not yet identified, and this
entry deliberately does not guess. What is certain is the observable: an interval owned by no
live attempt kept the marker fresh, and `worktreeIsLive` has no way to tell that from a real
one. It trusts a timestamp and never asks whether the writer is still working. The mechanism
was designed to distinguish "stale from a crash" from "live agent orphaned by a hard kill"
(bug 03); it does not distinguish either from "a timer nobody stopped".

**2. An attempt that never started still costs an attempt.** `handleAttemptError` treats a
worktree/spawn/IO failure as a failed attempt: `attempts: attempt`, requeue with backoff. The
backoff worked exactly as designed (6s, 22s, 9s, 19s, 33s) — and that is the problem. Against
a *persistent* environment fault, correct backoff just meters out the task's entire retry
budget over a minute and a half, spending nothing and learning nothing, and then the task is
dead for good with a cascade behind it.

This is the same principle [bug 11](11-a-stop-consumes-an-attempt.md) settled for operator
stops, and the reasoning transfers without modification: `maxAttempts` is *a judgement on the
work* — "this task has now failed N times on its own merits". A run that recorded **zero
turns and $0.00** is not a judgement on anything. It never reached the work.

## The fix, when it is written

**Liveness must mean liveness.** The marker already carries the writing PID and it is never
read. Two cheap rules make it honest: a marker from a dead process is stale regardless of its
timestamp, and a marker written by *this* process is only live if this process still has an
attempt holding that path (an in-process set of held paths, added on hold and removed on
release). That closes the crash case, the orphaned-agent case and this leak together, and it
makes the leak itself harmless rather than fatal.

**An attempt that never began must not cost an attempt.** In `handleAttemptError`, when the
run produced no turns and no cost, requeue without incrementing `attempts` — bounded by a
separate consecutive-infrastructure-failure counter so a permanently broken environment still
stops instead of looping forever. The failure belongs in the run history and on the board; it
does not belong on the task's record of its own merits.

## Unblocking it by hand, meanwhile

The branch is held by a worktree with nothing in it that matters:

```
cd workspace/e2feb1ac-fa7d-4f35-a937-0105d974fca2
git worktree remove --force "C:/Users/panko/AppData/Local/Temp/bos-wt-zCkhLW/13fc06e3-9698-401e-9cf3-30e80bef94e4"
git worktree prune
```

then revive the two tasks. Restarting the daemon clears the leaked interval too, but on its
own it does not remove the registration.
