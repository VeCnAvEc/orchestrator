# Overnight watch — Cross-Venue Arbitrage Desk

Project `e2feb1ac-fa7d-4f35-a937-0105d974fca2`. Nothing was fixed during the night; this
is observation only.

## Standing orders for the watch

- Pause the project at **$140** spent ($20 of headroom under the $160 cap, for work already
  in flight when the stop lands). The watcher does this itself rather than waiting to be told.
- Report any failure that is a **cause** rather than a casualty, and investigate it.
- Report anything that lands in the **"Needs you"** lane — that is a full stop until morning.
- Report the run ending, however it ends. Silence is not success.

## State when the watch started (03:0x)

| | |
|---|---|
| Status | running (resumed) |
| Tasks | 7 done · 2 running · 10 queued · 43 planned · **0 failed** |
| Spend | **$33.32** of $160 |
| Elapsed | 112m, of which 155m inside agents (concurrency 2) |
| Gate pass rate | 58% (7 of 12) |
| Spent without a merge | $22.68 — 68% of everything spent so far |
| Cut off at a limit | 5 runs |

The 36 failures from the evening were revived before the watch began (the operator pressed
"Retry 36 failed"), which is why the failed count reads 0. The revive granted each task a
fresh allowance on top of its tier cap.

## Prediction on the record, made at the start

The root cause of the evening cascade — **"apps/api: Fastify scaffold, typed config, TypeORM
datasource"** — is back in the queue at tier **T3** with a **$4 boost**, and it has already
spent **$8.06** against a tier cap of $8. Its effective headroom is therefore about **$3.94**,
against work that has twice failed to fit in $8 (once cut off at `max_turns`, once exhausted
on money).

**I expect it to fail again on the money cap, and to re-cascade the same ~35 tasks.** It was
left alone deliberately: the instruction was to observe, not to fix. The fix, when the
decision is taken, is to raise its tier (T5 = $32 / 200 turns) rather than to grant it
another few dollars at T3 — this task carries config, TypeORM, Redis/BullMQ and tests at
once, and the evidence is that it does not fit in a T3 budget.

Note it is also the task whose earlier work was destroyed by the worktree incident
(backlog #16), so it has been writing the same code from scratch three times.

## Publishing

The target repo is now `github.com/VeCnAvEc/Cross-Venue-Arbitrage-Desk` (private). The
orchestrator itself has no notion of a remote — it merges a green task into `main` and stops
there — so the watcher pushes `main` after every merge. The token lives in the Windows
credential store; `.git/config` holds a clean URL. Verified by comparing local and remote
`main`, not by trusting the exit code.

**The token pasted into the chat should be revoked and reissued** — it is in the session log.

## Timeline

- **23:27** — watch armed. Resumed the project; 2 running, 10 queued. 7/62, $33.32.
- **23:42** — 7/62, $40.82. Two tasks in flight (`arb-math: cost model` T2/haiku,
  `Component kit` T4/sonnet), both first attempt.
- **23:53** — **8/62**, $47.29. First auto-push; remote `main` confirmed at the same commit.
- **00:05** — **9/62**, $50.18, pushed. No failures since the resume.

## Money — the conclusion that matters for the morning

Measured on this run, not estimated:

| | |
|---|---|
| Spent | **$50.18** for **9** merged tasks |
| Cost per merged task, run to date | **$5.58** |
| Cost per merged task, since the watch began | **$8.43** (2 tasks for $16.86) |
| Remaining | 53 tasks |

At the run-to-date rate that is **~$296 to finish**; at tonight's rate, **~$447**. The budget
is $160 and the watcher pauses at $140.

**So the run will not reach the end of the plan.** Expect it to stop around **20 of 62
tasks**, some time after 04:00, with the remaining ~42 untouched. That is not a failure of
the run — it is the plan being roughly three times larger than the money allotted to it.

For comparison, the Dota Match Tracker finished 29 tasks for $88.65 — **$3.06 each**. This
project costs 1.8–2.7× more per task, which is what a Rust workspace plus a cold `cargo`
gate plus a much denser spec buys.

The decision in the morning is therefore not "why did it stop" but **which of the three**:
raise the budget to ~$300 and let it run; cut the plan (§12 admin panel is the obvious
candidate, it is worth ~10 tasks); or accept a partial build and stop at the API + engine.

## 00:17 — first root failure of the night, and it is the orchestrator's fault

**"EVM chain adapter (viem) for Sepolia + BSC Testnet"** (T3, cap $8) failed with
`task budget exhausted ($13.1457 ≥ $8)`.

| attempt | outcome | turns | cost | gate |
|---|---|---|---|---|
| 1 | ok | 88 | $5.77 | red at npm `lint` — a legitimate retry |
| 2 | ok | 112 | $7.38 | **passed — all 10 stages green** |

Attempt 2 finished its work and passed the whole gate: `committed`, all five cargo stages,
and all four npm stages. It was failed anyway and its branch was never merged, because
`decide()` checks the money caps *above* the gate verdict. **$13.15 bought a complete,
verified implementation and the orchestrator threw it away.**

Written up as backlog **#17**, with the fix (move the cap checks below the
"gate passed ⇒ merge" branch — the money is already spent by then, so refusing to merge
saves nothing and guarantees paying for the same work twice).

Not fixed tonight, per instruction.

### What is different about the other budget stop

Task `7b275680` ("apps/api scaffold") also stopped on money, but its gate never passed —
red on attempt 1, cut off at `max_turns` on attempt 2. **That one is the cap working
correctly.** The two cases look identical on the board and are not the same thing.

### A prediction about the revive

The EVM task was revived from the board with the standard +$4 grant. The cap becomes
`tier + boost` = $12, and the task has already spent $13.15 — so its next attempt is
**certain** to run, spend more, and fail on the same check. Expect roughly another $5–7
gone for nothing unless its tier is raised instead. Also recorded under #17.
