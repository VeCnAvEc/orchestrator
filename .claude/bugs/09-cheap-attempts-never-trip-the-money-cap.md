# 09. A task on a low tier burns all six attempts and the money cap never notices

**Status:** fixed — escalation now fires on the retry, not only at the end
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

## Confirmed a second time, on another task

`Journal + trade-timeline query endpoints`, T2/haiku, while this entry was being written:

```
att1  incomplete  101t  $1.31   no gate     ← ceiling
att2  incomplete  101t  $1.32   no gate     ← ceiling
att3  ok           69t  $1.25   red at test
att4  ok           78t  $0.88   red at test
att5  ok           69t  $0.97   red at test
```

Identical shape. Two independent instances is enough to fix the cause rather than keep
raising tiers by hand.

## The fix

Escalate on the **retry**, not at the end. A run whose outcome is `incomplete` and whose
`terminal_reason` is `max_turns` — with the turn count as a fallback for a stream truncated
before it could say so — raises the task one tier before it is requeued, and says so:

> `[escalated] ran out of turns (101/100) without finishing — raised to complexity 3 for
> more room.`

Deliberately **not** conditioned on new commits, unlike the pre-existing rule beneath it: a
task that cannot finish its first pass may legitimately have none yet, which is exactly the
case that rule cannot see. A red gate still does not escalate — that is a judgement on the
work, not evidence of a wrong tier — and nothing escalates past T6.

The simulation had no way to model a turn-ceiling cut-off, so a `turn-capped` behaviour was
added to it. The escalation was untestable without one, which is a small finding in itself:
the demo could not represent a failure mode the real runner produces routinely.

## Fixes considered and not taken

1. **Do not destroy the branch when the attempt cap trips on a red gate that is shrinking.**
   Harder — "shrinking" needs a definition, and preserving branches from genuinely wrong work
   is how you get garbage merged.
2. **Let the planner see tier outcomes.** Long feedback loop, no immediate value.

Related: three of the six failures were at `test`, consistent with the open hypothesis in
[07](07-test-stage-now-dominates-rejections.md).
