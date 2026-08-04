# 09. A task on a low tier burns all six attempts and the money cap never notices

**Status:** open — cause established, mitigated per-task by raising the tier
**Found:** 2026-08-05, `Auth pages and session handling` failed after 6 attempts
**Cost:** $5.92 across six attempts, nothing merged, one dependent blocked

## What was observed

```
att1  incomplete  101 turns  $1.16   no gate
att2  ok           75        $0.70   red at test
att3  ok           84        $1.03   red at test
att4  incomplete  101        $1.48   no gate
att5  ok           48        $0.52   red at test
att6  ok           83        $1.03   red at lint
```

Failed with `gate failed; retries exhausted (6/6)`. The **final** attempt's only error was:

```
apps/web/src/api/auth-context.test.ts  19:54  error  Unnecessary escape character: \[  no-useless-escape
```

One stray backslash in a test file. A seventh attempt would very likely have merged.

## Two causes, and they compound

**The tier was wrong for the work.** The planner assigned T2 ("small": haiku, 100 turns, $4)
to a task that builds several React pages plus session handling plus tests. Attempts 1 and 4
died at **exactly 101 turns** — the ceiling — producing nothing the gate could even look at.
Two of six attempts were spent discovering that the task does not fit its tier.

**Cheap attempts make the money cap inert.** The task cap is $4; six attempts totalled $5.92,
and no single attempt came near the cap, so the *money* guard never fired. `maxAttempts` was
the only thing stopping it — and when an attempt limit trips, the branch is destroyed,
because a red gate means "judged wrong". So the system spent six attempts inching toward
green and then threw all of it away on a one-character lint error.

The shape is: **a task too big for its tier fails slowly and cheaply**, which is exactly the
failure mode neither guard is designed to catch. An expensive task is stopped by money; a
looping task is stopped by attempts; a task that is merely *mis-tiered* keeps producing
almost-good attempts until the count runs out.

## What was done now

Raised the task to T4 (240 turns, $12) and retried it — attempts reset, its dependent revived
with it. That is a per-task operator action, not a fix.

## Candidate fixes, none applied

1. **Auto-escalate on turn-cap cut-offs.** The escalation path already exists
   (`nextTier` in `complexity.ts`) but only fires when the branch gained commits between
   attempts. A run cut off at the *turn ceiling* twice is itself evidence of mis-tiering,
   commits or not. This is the narrowest change and probably the right one.
2. **Do not destroy the branch when the attempt cap trips on a red gate that is shrinking.**
   Harder — "shrinking" needs a definition, and preserving branches from genuinely wrong work
   is how you get garbage merged.
3. **Let the planner see tier outcomes.** Long feedback loop, no immediate value.

Related: three of the six failures were at `test`, consistent with the open hypothesis in
[07](07-test-stage-now-dominates-rejections.md).
