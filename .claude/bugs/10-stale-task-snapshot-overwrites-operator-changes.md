# 10. Escalation computes the new tier from a stale snapshot and silently reverts operator changes

**Status:** fixed — `orchestrator.service.ts`, both escalation sites now re-read the task
**Found:** 2026-08-05, while checking that the manual T4 raise from bug 09 had held
**Cost:** no money directly — but it quietly undoes the one mitigation bug 09 recommends,
which is worse: the operator sees the board revert and cannot tell whether their change
was ever applied

## What was observed

`Journal + trade-timeline query endpoints` had been PATCHed to **complexity 4** by hand — the
per-task action bug 09 prescribes for a task that keeps dying at the turn ceiling. Some time
later the board showed it at **T3**, running on sonnet, with this feedback:

```
[escalated] real progress (0→101 commits) but ran out of room —
raised to complexity 3 (more turns + budget) and resuming.
```

The system had not failed to escalate. It escalated *downward*, from 4 to 3, and reported it
as a raise.

## The cause

Not a race between two writers — a **lost update from a stale read**. `execOneAttempt` loads
the task once, at dispatch, and holds that object for the entire attempt. An attempt runs for
tens of minutes. Both escalation branches then computed the next tier from that snapshot:

```ts
const bumped: Complexity = nextTier(asComplexity(task.complexity));
await this.store.patchTask(taskId, { complexity: bumped, ... });
```

`task.complexity` was `2` — true when the attempt started, false by the time it finished.
`nextTier(2)` is `3`, and the patch wrote `3` over the operator's `4`. The write is
last-writer-wins on a whole field, so nothing detected the conflict.

The sharp edge is *which* field this happens to. Complexity is the field an operator is most
likely to change on a live task, precisely because a task that is stuck is usually stuck for
tier reasons — so the window in which the operator acts is exactly the window in which the
attempt is running and holding a stale copy. The mitigation and the bug are attracted to the
same moment.

Both escalation sites had it: the pre-existing progress-based one at the end of a failed
attempt, and the turn-ceiling one added in bug 09's fix.

## The fix

Re-read the task immediately before computing the bump, and derive the new tier from what is
in the store now:

```ts
const current = asComplexity((await this.store.getTask(taskId))?.complexity ?? task.complexity);
const bumped: Complexity = nextTier(current);
```

That is the right level: escalation's *decision* (did this attempt hit the ceiling? did it
make commits?) legitimately belongs to the attempt that just ran, and reading that from the
snapshot is correct. Only the *arithmetic base* must be current, because it is the one input
another actor is expected to change. Falling back to the snapshot keeps the behaviour sane if
the task was deleted mid-flight.

A regression test drives the real shape: start an attempt, patch the tier to 4 while it is in
flight, assert the settled task is ≥ 4. It fails against the old code with `complexity: 3`.

## Fixes considered and not taken

1. **Optimistic concurrency on the whole task row** (version column, retry on conflict). The
   honest general fix, and probably right eventually — but it turns every patch into a
   fallible operation across a service that currently assumes patches succeed. Too large to
   land in the middle of a running project.
2. **Never let escalation lower a tier** (`Math.max(current, bumped)`). Treats the symptom;
   the same stale snapshot is still the basis for everything else the branch decides.
3. **Reload the whole task after the run.** Tempting, but then the attempt's own decisions
   would be made from state that changed underneath them — e.g. a task paused and resumed
   mid-attempt would take a different branch than the attempt it belongs to.

Related: [09](09-cheap-attempts-never-trip-the-money-cap.md) — this bug specifically defeats
that entry's recommended manual mitigation.
