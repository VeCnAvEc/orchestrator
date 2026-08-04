# 04. The worktree decorator implemented three of five methods, silently

**Status:** fixed in `933fbbe`
**Found:** 2026-08-04, while verifying that the fix for bug 03 actually fired
**Cost:** every "the work is kept, not thrown away" handover of the previous night was false

## What was observed

After shipping the heartbeat from bug 03, the running task had **no `.run` marker** beside
its worktree. The mechanism had tested green and did nothing in production.

Pulling that thread explained something left unresolved the night before: budget-stopped
tasks reported *"## Stopped — the work is kept, not thrown away"* and pointed at branches
that **did not exist**.

## The cause

`RecordingWorktree` in `orchestrator.service.ts` — the wrapper every real task actually runs
through — implemented `create`, `merge` and `destroy`. It did not implement `discard`, and it
did not implement the new `hold`.

The supervisor preserves a branch with:

```ts
if (preserve && input.ports.worktree.discard) await input.ports.worktree.discard(wt);
else await input.ports.worktree.destroy(wt);
```

An **undefined optional method is silently falsy**, so the condition was never true and
`destroy` ran instead — which deletes the branch. The intent in `supervisor.ts` was correct
all along; the decorator quietly overrode it. The heartbeat was swallowed the same way, which
is the only reason this was caught at all.

## The fix

Both forwarded, with `discard` degrading to `destroy` only when the inner adapter genuinely
has no notion of branches (the simulation). Two tests: one asserts the wrapper implements
every method the real adapter does — the generic form of this failure — and one drives
`discard` through the wrapper and checks the branch and its commit survive.

**The lesson worth keeping:** optional methods on a port plus a hand-written decorator is a
silent-failure machine. Anything added to `WorktreePort` must be forwarded, and the test
above is what enforces it.
