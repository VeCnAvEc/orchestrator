# 13. The planner's run is logged and then charged to nobody

**Status:** fixed — see below
**Found:** 2026-08-08, on the first minute of a fresh project (Cronwise), while checking that
the new project's numbers looked right before letting it run.
**Cost:** $1.25 of invisible spend on this project; $6–10 on each of the two earlier runs,
depending on how many planner attempts they took. Nothing was lost — the money was spent
either way — but a project's budget cap was systematically wrong by the price of its own plan,
and the operator was never shown it.

## What was observed

Right after intake, the API log said:

```
planner produced 12 tasks ($1.2473, 4/6870 tokens)
budget estimate for 81d20fa0…: worst case up to $64.00 across 12 tasks; project budget $60.00
```

and one second later `GET /api/projects/81d20fa0…` returned:

```json
{ "costMicroUsd": 0, "budgetMicroUsd": 60000000, "taskCount": 12 }
```

$1.2473 had been paid to Anthropic and the project believed it had spent nothing.

## The cause

`planWithAgent` returns `{ plan, costUsd, tokensIn, tokensOut, model }`. `buildPlan` used
every field of that except the money: it logged `costUsd` and returned `res.plan`. Nothing
called `addSpend`.

`addSpend` is the only thing that moves the counter the budget cap reads, and until this fix
it was called from exactly one place — `execOneAttempt`, once per finished attempt. Planning
is not an attempt: it has no task, no run row and no `execOneAttempt` around it. So the very
first agent run of every project was free as far as the cap was concerned.

The window this opens is bounded but real. The planner's cap is `maxUsdPerTask: 1.5` and it
may retry once on its fallback model, so a project can be up to ~$3 further into its budget
than it thinks — and on a project deliberately given a tight budget (this one: $60 against a
$64 worst case) that is the difference between the last task running and being refused.

### A second, larger divergence found while confirming this

A project reports two different numbers for the same thing:

| where | what it is | arbitrage run | Dota run |
|---|---|---|---|
| `project."spentMicroUsd"` (the cap reads this) | counter, moved by `addSpend` | $490.90 | $94.94 |
| `ProjectView.costMicroUsd` (the board shows this) | `sum(task.costMicroUsd)` | $481.31 | $88.65 |
| `sum(run.costMicroUsd)` | ground truth, one row per attempt | $490.90 | $94.94 |

The counter equals the sum over runs **to the microdollar** on both projects. The task sum is
short by $9.59 and $6.29 — so the number the operator watches is the one that loses money,
not the one that enforces the cap. Task cost is written in exactly one place,
`totals.costMicroUsd = task.costMicroUsd + costMicro`, computed from the task snapshot taken
at **dispatch** time; two attempts of the same task alive at once (which is precisely what
[#03](03-killed-daemon-deletes-live-worktree.md) / NEXT-PHASE #16 produce after a hard-killed
daemon) means the second one's write overwrites the first one's cost. That is a hypothesis
that fits both the arithmetic and the history of those two runs, not something observed
directly. **Not fixed here** — it wants the concurrent-attempt bug closed first, and this
entry exists so the next person does not have to re-derive the table above.

## The fix

`buildPlan` charges the plan the moment it has one, right where it already logs it:

```ts
const spend = await this.store.addSpend(project.id, toMicroUsd(res.costUsd), true);
```

Charged in the orchestrator and not inside `planWithAgent` deliberately: the planner is also
reachable from tests and from the fallback-model retry, and only the orchestrator knows which
project is paying. If planning alone reaches the budget the log says so — the run still
proceeds, because the honest thing at that point is to let the first dispatch refuse and
report it, not to fail the project from inside a helper.

The third argument is new. Postgres keeps one counter and does not care where a dollar came
from, so it ignores the flag. The in-memory store **derives** project spend from its tasks —
it had no place to put money that no task owns, which is why `addSpend` there had ignored its
delta since it was written. It now banks off-task spend separately and adds it in
`recomputeProject`, so `STORE=memory` and `STORE=postgres` agree instead of the demo store
quietly reporting a smaller number.
