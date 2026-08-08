# Cronwise — run log

A project I picked, wrote and started myself, to find out what the orchestrator does when
nothing is in its way. Deliberately chosen to need no human at any point: a dependency-free
TypeScript cron library + CLI. No network, no database, no UI, no accounts, no tokens, no
approvals — pure computation over strings and dates, every acceptance criterion checkable by
the gate.

Project `81d20fa0-f78e-42cb-aea7-4af7bf66146f`, budget $60, repo
`workspace/81d20fa0-f78e-42cb-aea7-4af7bf66146f`.

---

## Night four — 12 / 12, first attempt every time

| | |
|---|---|
| Tasks | 12 planned, 12 done, **0 failed, 0 retries** |
| Runs | 12 — one per task, all `success` |
| Money | **$12.80** of $60 in tasks, plus $1.25 the planner spent (see bug 13) |
| Wall clock | 17:51 → 18:51, of which ~35 min waiting for a slot behind the arbitrage run |
| Gate | 60 stage runs, 60 green (`committed typecheck lint test build` × 12) |

The delivered repo, verified by hand afterwards: typecheck, lint and build clean, **314 tests
passing**, and the CLI does what the spec asked —

```
$ node dist/cli.js explain "0 9 * * MON-FRI"      → at 09:00, Monday through Friday
$ node dist/cli.js next "*/15 * * * *" --count 3  → 12:15Z 12:30Z 12:45Z
$ node dist/cli.js next "0 0 30 2 *"              → (nothing — February 30 gives up at the horizon)
$ node dist/cli.js check "99 * * * *"             → Value "99" in field "minute" out of range 0-59 at offset 0; exit 1
```

### What made it easy, and is worth reusing

**The spec was written for a gate, not for a reader.** Every requirement names something
checkable, the four gate scripts were mandated in the first task, and the layout was fixed up
front instead of being left to the agents to negotiate.

**A custom project skill overrode the roles' default stack.** `backend.md` opens with
"Stack: NestJS + TypeORM + Postgres + Redis/BullMQ" and "Stay inside `backend/**`", which is
wrong for a library at the repo root. A ~60-line `cronwise-stack` skill said so explicitly —
including "where your role prompt says stay inside `backend/**`, read it as `src/**`" — and
not one of the twelve tasks put a file in the wrong place. Per-project skills are the lever
for building anything that is not a web app; without one the role prompts fight the spec.

**The plan was good.** 12 tasks, T1–T3, no designer (no UI to design), no human-required task,
dependencies that let two run in parallel most of the time. The planner sized this correctly
from the spec alone.

---

## Two bugs found, both fixed

### [13](../../bugs/13-planning-money-is-never-charged.md) — the planner's own run is charged to nobody

Found in the first minute: the log said `planner produced 12 tasks ($1.2473)` and the project
reported `costMicroUsd: 0`. `addSpend` — the only thing that moves the counter the budget cap
reads — was called from `execOneAttempt` alone, and planning is not an attempt. Every
project's first agent run was free as far as its cap was concerned, by up to ~$3.

While confirming it, a second divergence: the number the board shows (sum over tasks) is
short of the number the cap enforces (sum over runs) by **$9.59** on the arbitrage run and
**$6.29** on the Dota run. The counter equals the sum over runs to the microdollar; the task
sum loses attempts. Written up, not fixed — the likely mechanism is two attempts of one task
alive at once, which wants its own investigation.

### [14](../../bugs/14-worktree-removal-guts-the-shared-install.md) — worktree teardown deletes node_modules through the junction

This one only showed up because I opened the finished repo and tried to use it:

```
$ npm run typecheck
"tsc" is not recognized as an internal or external command
$ ls node_modules
.vite
```

176 packages had been installed there an hour earlier. `git worktree remove --force` follows
the Windows junction that shares `node_modules` into each worktree and deletes what is on the
far side of it. Proven with a probe that has no orchestrator in it: shared directory
`['.bin','typescript']` before, `[]` after. Node's `fs.rm`, two lines below it in the same
function, does *not* do this — which is why the destructive line was never suspected.

And `ensureRepoDeps` guarded on `existsSync(node_modules)`, which an empty directory passes,
so the one mechanism that could have repaired it was guaranteed not to notice.

The cost was hiding in plain sight in the transcripts: **11 of 12 tasks ran `npm install`
themselves, 8 of them only after a gate stage had already failed on missing dependencies.**
Each task gutted the install for the next one, each next one paid turns to rediscover it and
repaired it by installing through the junction — and the last teardown of the project had
nobody left to repair it, which is the state I found it in.

This is a strong candidate for a contributing cause of **06** (working tree ends up emptied)
and worth re-reading next to **07** (test-stage rejections): a `test` stage is exactly where a
half-present `node_modules` surfaces.

Fixed by unlinking the junction before anything deletes the checkout, in all four teardown
paths, plus a `hasInstall()` check that can tell an empty directory from an install.
`test/worktree-shared-deps.test.ts` — 7 tests against a real git repo and a real junction,
verified red before the fix.

---

## Also corrected

`NEXT-PHASE.md` listed **#16** and **#17** as open. Both were fixed in `fe05eb9` the same day
that file was written, and are written up in the bugs folder as 03 and 01. It had been telling
every reader since that a hard-killed daemon still eats a live agent's worktree and that a
green attempt still gets failed on the money cap. Only **#15** is genuinely open.

## Note on the numbers above

The fixes for 13 and 14 are committed but were **not** live during this run — the API started
before them. So the $12.80 excludes the planner's $1.25, and every task here paid the
`npm install` tax. A rerun on the current code should come in cheaper.

## Still open

- **07** — test-stage rejections. Bug 14 is a new suspect for it.
- **08** — orphaned run rows on recovery.
- **#15** — `writeScope` declared in the manifest, enforced nowhere.
- The display-vs-enforcement money divergence described in bug 13.
- The GitHub token pasted in chat is still live — revoke it.
