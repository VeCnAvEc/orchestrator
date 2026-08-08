# NEXT PHASE — Orchestrator UX & features (backlog TZ)

> These features target the **orchestrator app itself** (NestJS backend + React frontend),
> not any target project it builds.

## STATUS (updated 2026-08-08)

**Bugs 0a, 0b and items #1–#14 are shipped. Of the three that were open, only #15 still is.**
- **#15** — `writeScope` is declared in the manifest and enforced nowhere; read it before
  trusting role boundaries. **Still open.**
- **#16** — a hard-killed daemon leaves live agents whose worktree the next attempt deletes.
  **Fixed** in `fe05eb9` (the attempt holds its checkout for as long as it runs —
  `worktree.hold()` in `supervisor.ts`, `test/worktree-hold.test.ts`), written up as
  [bug 03](bugs/03-killed-daemon-deletes-live-worktree.md). Pressing Stop before restarting
  the API mid-run is still the polite thing to do — it is no longer the thing standing
  between you and losing a task's work.
- **#17** — the money cap was checked above the gate verdict, so an attempt that finished and
  passed every stage was failed and never merged. **Fixed** in `fe05eb9`: `decide()` banks a
  verified result before any cap check, since the money is already spent by then. Written up
  with the full evidence as [bug 01](bugs/01-cap-discards-verified-work.md).

  Both were listed as open here because this file was written the same day the fix landed and
  never revisited. If you are reading it for what to work on, trust
  [`bugs/README.md`](bugs/README.md) — it is maintained per run.

Shipped after #14, on the same branch (`feat/backlog-12-13-14`):
- **The model on every task card** — `task.model` is stamped when an attempt starts and
  backfilled from run history; a task that has not run yet shows what it *will* run on, via
  `GET /api/models`. The endpoint and the dispatcher share one `resolveModel`, so the board's
  promise and the actual run cannot drift.
- **Per-project skills** — `/skills` is the shared library, projects reference it (an edit
  there reaches the next run of every project using it) and can carry their own markdown.
  Additive on top of the role's own skills, narrowable to roles, deduplicated by content so
  picking a skill a role already has does not send it twice. Intake is now two steps, so the
  choice is asked rather than scrolled past. Fixed on the way: `readAgentFile` cached forever,
  which made "edits apply to the next agent run" false for any long-lived daemon.
- **The gate speaks Rust** — a repo with a `Cargo.toml` gets `cargo check → fmt → clippy
  (-D warnings) → test → build`; a polyglot repo gets both halves. `CARGO_TARGET_DIR` points
  at the per-task cache so a retry is not a cold rebuild, cargo stages get their own timeout,
  and the test stage narrows to a single crate when the diff lives in one. A missing component
  is skipped, like an npm script the repo never defined. Needs a linker: on Windows that means
  MSVC build tools, without which `cargo test`/`build` cannot run at all.

Historic note, still true of #1–#14:

**✅** Bugs **0a, 0b** and items **#1–#14** are shipped, with
**221 backend tests passing serially**, typecheck + lint clean, the migration applied to a
real Postgres 16, and the new UI driven live in a browser. (Every section below still reads
as a spec; treat all of them as SHIPPED — do not redo. Git history has the commits: e.g.
`8c6abaf` bugs, `51b5349` #5/#9, `19a44e0` #1/#2/#3/#7, `97981a4` #4, `78dd818` #8,
`ddaa4dd` #6, plus #10/#11. #12/#13/#14 landed on the `feat/backlog-12-13-14` branch.)

What the last three added, in case you are looking for it:
- **#12** — `GATE_SCOPE` (`diff` default / `full` escape hatch). The test stage runs
  `vitest related` / `jest --findRelatedTests` over the branch's own diff; typecheck/lint
  get a per-task cache under `.git/bos-gate-cache/<taskId>` (which is why worktree paths
  are now stable per task). Every narrowing degrades to the full command when it cannot be
  proven safe. `power.modelByTier` in the manifest routes model by complexity tier.
- **#13** — a real `designer` role (`agents/roles/designer.md` + `agents/skills/design.md`,
  `writeScope: frontend/**`), and fable on planner/designer/security, each with
  `power.fallbackModel` — a stalled experimental model drops to the fallback on the next
  attempt, and a failed planner run retries once on it.
- **#14** — `TaskStatus.needs_human` + `ProjectStatus.needs_human`, a `humanRequest` column,
  the ` ```needs-human ` escalation protocol in every real-run prompt, `POST
  /api/tasks/:id/resolve` (which seals a pasted credential into the credential store), and
  the "🖐 Needs you" board lane + resolve panel.

**Possible next steps (nothing is blocking):**
- The sim demo plan has no human-required task, so the zero-setup demo never shows the lane.
  Adding one would mean the demo project no longer settles — `orchestrator.test.ts` expects
  7 tasks and waits for Done/Failed, so that test would need to learn about the lane too.
- The fable experiment is unmeasured: watch cost/quality/rate-limits per role on the next
  real run before deciding whether planner and security keep it.

Context: the first full Dota build succeeded (29/29, $88.65) at
`workspace/e05874da-2a9a-44b4-becc-f96ae3082bc3`; it runs locally (backend :3100, frontend
:5273, `OPENDOTA_CLIENT_MODE=http`). The orchestrator itself: API :3000, web :5173, Postgres/
Redis/Qdrant via `infra/docker-compose.yml`. Known flake: the repo-lock concurrent-merge test
fails only under FULL parallel suite load — run tests serially (`--no-file-parallelism`).

## 0. BUGS — fix these FIRST (found during the first full Dota run, 2026-08-01)

> ✅ DONE 2026-08-02 (commit 8c6abaf): both 0a and 0b fixed with regression tests.

### 0a. Worktree dep provisioning misses npm-workspace sub-packages ✅ DONE
`ensureRepoDeps` (backend/src/api/orchestrator/workspace.ts) hashes only the ROOT
`package.json` + `package-lock.json` to decide whether to re-install. In an npm workspace the
target project builds, dependencies added to a sub-package (e.g. `frontend/package.json`) do
NOT change the root hash, so the main repo's `node_modules` goes stale and never gets the new
deps. It didn't break the run (agents install in their own worktrees), but any direct/gate run
in the main repo fails with "Cannot find module …". **Fix:** include every workspace
sub-package's package.json in the hash (or just always run `npm install`, letting npm's own
up-to-date check no-op) so the shared node_modules stays complete.

### 0b. Merge cycle leaves the main working tree de-synced from HEAD
After merges, `workspace/<id>` often has HEAD at main with all files committed, but the working
tree on disk shows them as deleted (`git status` → `D`), so opening the repo in an editor shows
almost nothing. Code is always safe in git; it's cosmetic + confusing. `mergeWorktree` does
`git checkout <base>` then merge, and between tasks the tree is left emptied. **Fix:** ensure the
merge cycle leaves the main working tree populated at `main` (e.g. a `git checkout -- .` /
`git restore` after the merge, or don't leave the tree in a checked-out-but-empty state).

## 1. Per-task prompt list on the frontend (with cost)
On a task, show the list of **prompts that were sent for that task** (one per attempt/run).
- Each prompt shows its **final cost** once its run is completed.
- If the prompt/run is still **in progress → do NOT show a cost** (blank / "running").
- Backend already stores this as `Run` + `Event` rows per task; surface them in the task view.

## 2. Prompt count per task
When opening a task, show the **total number of prompts** (runs/attempts) for that task —
a simple count at the top of the task detail.

## 3. "How the task was done" description on task open
When opening a task, show a **description of how it was completed** (a human-readable summary
of what the agent did). Source: the run transcript / final result event / a generated summary.
Ties into the existing transcript work (`feat(ui): transcripts`).

## 4. Project skills — view + add + edit
On a project, show the **list of skills** used by its agents. Allow the operator to:
- view each skill,
- **add a new skill**,
- **edit an existing skill**.
Backend: skills currently live in `agents/skills/*.md` referenced by `agents/manifest.json`.
Needs a skills API (CRUD) + a frontend page/panel. Decide storage (files vs DB) during planning.

## 5. Delete a project
Add the ability to **delete a project** (and its tasks/runs/events, and optionally its
workspace repo). Backend: `DELETE /api/projects/:id` with cascade; frontend: a delete action
with confirmation.

## 6. In-app AI assistant (per-task chat)
An **AI assistant inside the app**. Example flow: the user opens a task and wants to ask
something about it, or **translate** something, or ask to **fix** something — the assistant
answers and **explains the current task** (it has the task's context: spec, prompts, runs,
feedback, produced code/diff). Backend: an assistant endpoint that builds context from the
task and calls the Claude CLI/subscription; frontend: a chat panel on the task view.

## 7. Full live updates
Everything must update **live** — the user should see a task move from **in progress → Done**
(and similar transitions) in real time without refresh. socket.io live-store already exists;
audit and make sure ALL relevant transitions (task status, run start/finish, prompt cost,
project progress) push live and the UI animates them.

## 9. Raise a project's budget on the fly (in the project)
Be able to **increase a project's money budget live, from inside the project** (UI control +
API). Today there is no lever: `PATCH /:id/policy` only toggles `allowPush`, and the dispatch
gate hard-blocks on `spentMicroUsd >= budgetMicroUsd` (orchestrator.service.ts ~line 479);
`retry-failed { moreUsd }` only boosts **per-task** budget, not the project cap — so a project
that exhausts its budget cannot be continued through the API.
- Backend: extend `PATCH /:id/policy` (or a new endpoint) to accept `budgetUsd` and update
  `project.budgetMicroUsd`; after raising it, budget-stopped tasks should be resumable
  (`resume` / `retry-failed`) and continue from their preserved branches.
- Frontend: a "raise budget" control on the project (with the current spend vs budget shown).
- Discovered 2026-08-01 while testing the Dota run against a $25 cap.

## 8. Rebrand: remove all "BOS", use "vecnavec Orchestrator"
Remove **every** "BOS" mention across the app and replace with the nickname
**"vecnavec Orchestrator"** — UI titles/headers, page `<title>`, README/docs where user-facing,
env/service names where they surface to the user, Telegram messages, etc. Do a full sweep
(`grep -ri "bos"`), keep code identifiers sane, but no "BOS" visible anywhere to the user.

## 10. Task priority numbers, complexity tiers, and an honest budget estimate
Give every task a **priority number** and a planner-assigned **complexity**, and have the
planner produce a **strict upfront cost estimate** for the whole project.

- **Priority number per task** — an explicit order that decides *when* a task moves into
  in-progress and starts running. Surfaced on the board (the number next to each task). It
  drives scheduling within what the DAG dependencies allow (deps still gate readiness; the
  priority orders the ready set).
- **Complexity per task (fine-grained)** — 3 levels (simple/medium/hard) are too coarse and
  make the budget estimate abstract. Use a **finer scale** so summing task costs gives a real
  number. Proposed **6-tier** scale (calibrate the dollar figures when we build), each tier
  mapping to a concrete per-task allowance:
  | tier | name | per-task budget |
  |------|------|-----------------|
  | 1 | trivial | $2 |
  | 2 | small | $4 |
  | 3 | moderate (base) | **$8** |
  | 4 | large | $16 |
  | 5 | complex | $28 |
  | 6 | very complex | $44 |
  (Prefer this over a free-form number — a bounded tier→dollar map keeps estimates
  reproducible. A numeric 1–10 with a formula is an acceptable alternative if we'd rather
  interpolate.) The planner assigns the tier; the tier decides the grant, so hard tasks get
  their extra allowance and don't fail on the per-task cap the way the Dota migration did.
  **The tier must also scale `maxTurns`, not just dollars** — in the Dota run both the
  migration and the "Routing/layout" task were turn-bound (hit the 80-turn cap and had to
  resume across attempts, which is costly); a complex tier should raise the per-run turn
  budget too so a big task can finish in one attempt.
- **Honest project cost estimate** — before/at planning, the planner sums the estimated cost
  of ALL tasks (base + complexity extras) and tells us plainly: "all tasks may cost ~$N, your
  budget is $M." It must be **strict and honest — no sycophancy / no sugar-coating** ("не
  лижет жопу"): if the budget looks short, say so directly. But it is a **warning only** — it
  must NOT block or throttle execution; tasks still run, we just go in informed.
- Discovered 2026-08-01: the Dota run hit the per-task cap ($4) on a hard migration and the
  project cap with no upfront cost visibility.

## 11. Planner should maximize parallelism of independent branches
Observed 2026-08-01 on the Dota run: with AGENT_CONCURRENCY=2 only ONE task ran for long
stretches because the planner chained backend endpoints into a near-linear dependency chain
(each endpoint depends on the previous), and the frontend/qa tasks depended on the whole
backend. Concurrency is a ceiling, not a floor — a chain-shaped DAG wastes it.
- Instruct the planner to only add a dependency that is REAL (a task needs another's output),
  and to keep independent branches (e.g. backend API vs frontend scaffolding, unrelated
  endpoints) parallel so the ready-set is usually ≥ the concurrency cap.
- Optionally: a post-plan check that warns when the critical path is much longer than
  tasks/concurrency (i.e. the plan is more serial than it needs to be).

## 12. Speed: scoped gate, model-by-tier, and caching
Observed 2026-08-01: the Dota run is slow not because of code volume but because every
attempt re-runs the FULL gate (typecheck/lint/test/build over the whole project) and each
task is a real agentic loop (100–350 events) run mostly serially. Levers:
- **Scoped gate** — run only the tests/build affected by the task's diff, not the whole
  suite every attempt (the single biggest per-attempt cost).
- **Model by complexity tier** — trivial/small tasks on a fast cheap model (haiku),
  complex ones on sonnet/opus. The complexity tier from #10 already gives the signal.
- **Cache typecheck/build** between attempts of the same task (incremental tsc, vite cache).
- Combined with #11 (parallelism) this is where most of the wall-clock savings are.

## 13. Give `fable` a role + add a `designer` role for stronger UI
Requested 2026-08-02. `fable` (claude-fable-5) is currently unused; try it where its strengths
fit — NOT as a cheap tier (it's ~2x price and often rate-limited, see the fable memory note).
- **planner** — try fable as the planner model (it may plan/structure well).
- **NEW `designer` role** — the first Dota build's UI came out weak; add a dedicated design role
  (owns look & feel, layout, design tokens, component polish, responsive/theming) and try fable
  on it. Wire it into the manifest (skills/rights/power), the planner (so it emits designer
  tasks), and the role router. This is both a new role AND a fable experiment.
- **security** — maybe try fable here too, BUT unclear whether it gets rate-limited/blocked on
  security-type prompts; treat as experimental and fall back to opus if it stalls.
- Keep it experimental: measure quality vs cost/rate-limits per role before committing.

## 14. "Human-required" task lane (things the agent physically cannot do)
Requested 2026-08-02. Some tasks an AI simply cannot complete itself and must hand to the
operator — e.g. for a social-network project: create a bot and obtain its token, get developer
access on developer.facebook.com, request Meta's permissions/app review for release, verify a
domain, add a payment method, complete OAuth consent screens, upload to an app store, etc.
- **New status/lane** (a new board tab, e.g. "Needs you" / blocked-on-human) where such tasks
  land instead of failing or looping. They do NOT count against the agent's retry/budget.
- The **planner** flags a task as human-required when it needs an external credential/access/
  approval the agent can't obtain; OR an agent can escalate a task to this lane at runtime when
  it hits such a wall (e.g. "needs FACEBOOK_APP_TOKEN").
- Each such task shows **clear instructions**: exactly what to do, where (the URL/portal), and
  what to paste back (the token/credential) — which then flows via the credentials system (see
  the existing secrets/credentials feature) so dependent tasks unblock.
- Dependents stay blocked (not failed) until the human provides what's needed, then resume.
- This is what lets the orchestrator build things like a real Telegram/Facebook app end to end:
  it does everything it can, and cleanly parks the few steps only a human can perform.

## 15. `writeScope` is declared but never enforced — decide what it is
Found 2026-08-02 while assigning project skills to roles.

`agents/manifest.json` gives every role a `writeScope` (`backend/**`, `frontend/**`,
`{backend,frontend}/**/*.{spec,test,e2e}.*`, `none`). `roleProfile` reads it into
`RoleProfile.writeScope` — and **nothing else in the codebase ever reads it.** Three
references in total, all inside `backend/src/common/manifest.ts`. It is not in the system
prompt, not in the PreToolUse hook, not checked at merge.

So today a designer agent can rewrite the Rust engine, a QA agent can edit production code
instead of tests, and nothing notices. Isolation is real (git worktrees + the gate), but
*role* isolation is currently fiction. The manifest advertises a control that does not exist,
which is worse than not advertising it — see the same argument in `agents/skills/security.md`
about the denylist ("a prompt saying don't run rm -rf is not a control").

**What makes this non-trivial:** a fixed glob per role only fits repos laid out as
`backend/` + `frontend/`. The arbitrage-desk spec uses `apps/` + `crates/` + `packages/`, and
those scopes match nothing in it. Enforcing the current values as-is would have blocked every
agent on its first task. So this is a design decision, not a one-line fix.

Options, roughly in order of how much they promise:
1. **Delete the field.** Honest, one commit, and the manifest stops claiming a control it
   does not have. Role boundaries stay a matter of prompt + skills.
2. **Put it in the system prompt.** Cheap, and it does change behaviour — but it is a request,
   not a control, and it must be described as one.
3. **Enforce it in the PreToolUse hook** (`backend/src/driver/deny-hook.mjs` already exists,
   already exits 2 to block, already reads the manifest). Real enforcement for `Edit`/`Write`,
   and it must handle the multi-root problem: either per-project overrides (they would sit
   naturally next to project skills, which are already per-project), or scopes expressed as
   intent (`role: frontend` → the project declares where its frontend lives) rather than as
   a path glob baked into the roster.
   Note the hook only sees tool calls, so an agent writing a file via `Bash` (`cat > x`) would
   bypass a naive check — the guard has to cover that path too or admit it does not.

Whatever is chosen, the acceptance test is the same: a designer agent attempting to write
outside its scope is stopped (or the field is gone), and the check does not fire on a repo
whose layout differs from the manifest author's assumptions.

## 16. A hard-killed daemon leaves live agents whose worktree the next attempt deletes
Found 2026-08-03, on the arbitrage run. Cost one task's completed work.

**What happened.** The API was killed with `taskkill /F` mid-run to pick up a fix. That does
not kill the spawned `claude` children — they keep working. The new instance's snapshot
recovery re-enqueued the in-flight tasks; the fresh attempt called `createWorktree`, which
force-removes and `rm -rf`s any worktree registered for that task id — **out from under the
agent still writing into it**. The agent watched `.git`, `apps/`, `crates/` and `Cargo.toml`
disappear mid-session, finished its implementation, and then could not commit a line of it.
Gate failed at `committed` with "No commits on this task branch"; the agent escalated to
`needs_human` blaming the neighbouring fixture worktrees, which was wrong.

**Evidence:** three runs of task `7b275680…`, all recorded as `attempt: 1`, overlapping in
time, two of them still `running` with no `endedAt`. The worktree ended up on the mkdtemp
fallback path (`bos-wt-yZID09/`) because `git worktree add` at the stable path failed after
the wipe. Branch `task/7b275680…` sat at a main commit with nothing of its own.

**Why the obvious fix does not work.** Making the "clear the stable path" step go through
git instead of `rm -rf` (checking `listWorktrees` first) is ineffective: the self-heal loop
at the top of `createWorktree` has *already* done `worktree remove --force` + `rm -rf` for
that task id by then. Both call sites are deliberately destructive, and for a good reason —
a crashed daemon really does leave stale worktrees that block `worktree add`.

The real problem is that **"stale from a crash" and "live agent orphaned by a kill" are
indistinguishable from the filesystem**. Options:

1. **Heartbeat file.** The run writes `.bos-run` (pid + timestamp) into its worktree and
   refreshes it every few seconds. Before wiping, a fresh heartbeat means "somebody is in
   there": take the mkdtemp fallback path instead of destroying it, and log loudly. Cheap,
   no cross-process coordination, and it degrades correctly — a stale file is just old.
2. **Kill the children with the parent.** A Windows job object (or process group + a
   `SIGTERM` handler that awaits `onModuleDestroy`) so no agent outlives the daemon. Does
   not help against `/F`, which is the case that actually happened.
3. **Refuse to re-dispatch what may still be running.** Recovery could park a task whose run
   row is `running` with a recent `startedAt` instead of re-enqueueing it, and let a human
   decide. Safe, but it makes an ordinary crash need an operator.

1 is the one worth building; 2 is worth having anyway.

**Until then, the procedure is:** do not hard-kill the API while a real run is in flight.
Press **Stop** on the board first (it aborts the agents through their AbortSignal), then
restart, then **Resume**. A restart between runs is fine.

## 17. The money cap discards work the gate already passed
Found 2026-08-03 on the arbitrage run. Cost $13.15 of finished, verified work in one go.

`decide()` (backend/src/engine/policy.ts) checks the caps **first**, above everything:

```
// 1. Hard budget stops — these override everything (cost is non-negotiable).
if (taskSpentUsd >= budgets.maxUsdPerTask) return { action: "fail", … }
…
// 3. Clean success → the gate is the arbiter.
if (outcome === "ok") { if (gatePassed === true) return { action: "merge", … } }
```

So an attempt that **ran to completion and passed every gate stage** is failed anyway if
the spend is over the cap, and its branch is never merged.

**The reasoning in that comment is wrong for this case.** The money is already spent by the
time `decide()` runs. Refusing to merge does not save a cent — it throws away what was paid
for and guarantees the work will be paid for again. A cap should stop work from *starting or
continuing*; it should not veto banking a result that is finished and green.

Evidence, task `db37edc1` "EVM chain adapter (viem) for Sepolia + BSC Testnet", T3 (cap $8):

| attempt | outcome | turns | cost | gate |
|---|---|---|---|---|
| 1 | ok | 88 | $5.77 | red at npm `lint` — a legitimate retry |
| 2 | ok | 112 | $7.38 | **passed — all 10 stages green** |

Total $13.15 ≥ $8 → `fail`, nothing merged. Compare task `7b275680`, which also stopped on
money but whose gate never passed (red, then cut off at `max_turns`) — that one is the cap
working as intended. The two cases must be told apart.

**Fix:** move the budget stops below the `outcome === "ok" && gatePassed === true` branch,
so a green attempt always merges and the cap applies to the *next* dispatch. The pre-dispatch
check (`orchestrator.service.ts`, `addSpend(project.id, 0)` before the run) and the
`retry && !spend.exhausted` guard already stop future spending correctly — this is only about
the merge case. A test should pin it: gate green + over cap ⇒ `merge`, not `fail`.

**Related, same night:** reviving a task that is already over its cap is a guaranteed waste.
The revive grants `+$4` on top of the tier cap (`tierBudgets`: `maxUsdPerTask = tier + boost`),
so the EVM task came back with a $12 cap against $13.15 already spent — its next attempt is
certain to run, spend, and then fail on the same check. A revive should raise the cap to at
least *above what the task has already spent*, or say plainly that it cannot help.

---
### Notes for when we start
- Items 1–3, 7 are mostly **surfacing existing backend data** (Run/Event/transcript) + live wiring.
- Items 4–6 need **new backend endpoints** (skills CRUD, project delete, assistant).
- Item 8 is a **global rebrand sweep**.
- Confirm with the user whether skills are edited as files-in-repo or moved to DB (#4).
