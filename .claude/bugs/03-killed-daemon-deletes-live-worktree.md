# 03. A new attempt deleted the checkout a live agent was still writing into

**Status:** fixed in `fe05eb9`
**Found:** 2026-08-03, from an agent's own escalation report
**Cost:** one task's complete implementation, written three times over

## What was observed

An agent reported that `.git`, `apps/`, `crates/`, `Cargo.toml` and `.gitignore` vanished
from its worktree **mid-session**. It finished its implementation anyway and then could not
commit a line of it; the gate failed at `committed` with "No commits on this task branch".

The agent blamed the neighbouring fixture worktrees (`crash-task`, `conf-a`, …). That was
wrong, and worth noting: a plausible-sounding diagnosis from the thing that was broken.

Evidence that settled it: **three runs of the same task, all recorded as `attempt: 1`,
overlapping in time**, two still `running` with no `endedAt`. The worktree ended up on the
mkdtemp fallback path because `git worktree add` failed at the stable path after the wipe.

## The cause

The API was hard-killed with `taskkill /F` to pick up a fix. That does not take the spawned
`claude` children with it — they keep working. Snapshot recovery in the new instance then
re-enqueued their tasks, and `createWorktree` force-removed and `rm -rf`'d the worktree for
that task id, out from under the agent still using it.

The deeper problem: **"stale from a crash" and "live agent orphaned by a kill" are
indistinguishable from the filesystem**, and both cleanup paths are deliberately destructive
for good reasons.

## The fix

A worktree carries a heartbeat file while an attempt holds it, refreshed every 30s. Both
cleanup paths skip an occupied path and take a fresh one instead. The marker sits **beside**
the checkout, never inside it — agents commit with `git add -A` and would otherwise commit
it into the product's history. A stale or corrupt marker reads as free, so a crashed run
cannot block its own retry forever.

Verified in production: two live tasks holding claims three seconds old.

**Procedure, until something better exists:** press Stop on the board before restarting the
API during a real run. Stop aborts agents through their AbortSignal; `/F` does not.
