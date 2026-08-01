# BOS Orchestrator

Autonomous agent orchestrator: takes a spec (TZ), plans it into a DAG of atomic
tasks, and drives specialized AI agents to build the app **to completion** — with
a deterministic quality gate, retries with feedback, budgets, live telemetry
(tokens + USD), and snapshot recovery.

Agents are driven by the **`claude` CLI in headless mode on a subscription** (no
API keys). The CLI's `stream-json` output reports token usage and
`total_cost_usd` per run, so cost/telemetry works on the subscription.

> Design principle: **Spec-Driven, not vibecoding.** Every task is atomic, runs in
> an isolated git worktree, and is accepted only when a deterministic gate passes
> (commit → typecheck → lint → test → build). No LLM self-assessment decides "done".

---

## Architecture

```
                         React + Vite + Tailwind + Framer   (frontend/)
                                     │  REST + WebSocket
                                     ▼
                          NestJS API + WS gateway            (backend/src/api)
                                     │  enqueue attempts
             ┌───────────────────────┼───────────────────────┐
             ▼                       ▼                        ▼
      PostgreSQL 16            Redis 7 + BullMQ          Telegram bot   (backend/src/tg)
   (projects, tasks,        (durable queue, retries,      (spec intake →
    runs, events, cost)      concurrency, recovery)         intake API)
             ▲                       │
             │                       ▼
             │              Orchestrator service           (backend/src/api/orchestrator)
             │        planner → dispatch → attempt → gate → merge/retry
             │                       │  spawns
             │                       ▼
             └──────────  claude CLI agents in git worktrees  (backend/src/driver)
                          workspace/<projectId>/  (the repo being built)
```

Three independent switches decide what the same code does (all in `.env`):

| Switch | Values | Meaning |
|---|---|---|
| `STORE` | `memory` · `postgres` | where state lives (TypeORM + auto-migrations for Postgres) |
| `QUEUE` | `inline` · `bullmq` | in-process bounded pool, or durable Redis jobs that survive a crash |
| `RUNNER` | `sim` · `claude` | deterministic simulation, or real agents in real git worktrees |
| `MEMORY` | `off` · `pg` · `hybrid` | agent memory: none, the Postgres bi-temporal graph, or that plus Qdrant vector recall |

`memory + inline + sim` is the zero-setup demo; `postgres + bullmq + claude` is the
production daemon. Everything in between is valid — the engine never knows which.

## Repo layout

```
backend/                 NestJS + TypeORM + BullMQ (npm)
  src/api/               REST + WebSocket gateway, intake, read models
    orchestrator/        the loop: plan → dispatch → attempt → gate → merge/retry
                         sim.ts (simulated agent) · claude-runner.ts (real adapters)
                         workspace.ts (repo bootstrap/adoption, constitution, change specs)
    store/               IStore + in-memory store + TypeOrmStore + DI module
    queue/               dispatcher seam: InlineDispatcher · TaskRunner (BullMQ)
  src/driver/            spawn `claude` CLI, parse stream-json, git worktrees,
                         repo-lock.ts (single-writer lock), denylist (guard + PreToolUse hook)
  src/engine/            planner, DAG, gate, retry/budget policy, supervisor, recovery
  src/entities/          TypeORM entities · src/migrations/ schema
  src/memory/            agent memory: bi-temporal fact graph (Postgres), episodes,
                         Qdrant client, local embeddings, evidence → facts
  src/credentials/       sealed secret store, per-project/per-role grants, delivery
                         to the agent process (env vars, SSH key, push exemption)
  src/common/            config (.env loader), agents/manifest.json loader, keyed mutex
  src/tg/                grammY Telegram listener → intake API
  scripts/smoke-agent.ts one real agent run, end to end, for a few cents
frontend/                React + Vite + Tailwind + Framer Motion
  src/pages/             Projects · Tasks (kanban) · RunDetail
  e2e/                   Playwright specs driving the live board
agents/                  Agent roster: skills, roles, rights, "power" (models)
  manifest.json          role → skills + rights + model routing + budgets + denylist
infra/                   docker-compose (postgres + redis + qdrant)
workspace/               git repos the orchestrator builds INTO (gitignored)
```

## The orchestration loop (goal + loop + dynamic workflow)

1. **Intake** — a spec arrives (frontend text/`.md` upload, or Telegram). A `Project`
   row is created; the raw spec is stored.
2. **Plan** — the *planner* agent (`claude` CLI, read-only rights, `opus` per the
   manifest) turns the spec into a **DAG** of atomic `Task`s with dependencies and
   acceptance criteria each. The output is parsed and validated (unknown deps and
   cycles are rejected) before anything is persisted.
3. **Dispatch** — every task whose deps are `done` is queued. Up to
   `AGENT_CONCURRENCY` attempts run in parallel.
4. **Execute** — a role agent (backend/frontend/designer/qa/security) runs in its **own
   git worktree/branch** off `main`. Isolation is enforced by git, not by the LLM. The
   role's system prompt, tool allow-set and model come from `agents/manifest.json` — and
   the model also follows the task's **complexity tier**, so a trivial task is not run on
   the model a very complex one needs.
5. **Gate (deterministic)** — in the worktree: `committed → typecheck → lint → test →
   build`, fail-fast, running only the stages the target repo actually defines. The gate
   is also the biggest per-attempt cost, so it narrows itself: the test stage runs only
   the tests **related to that branch's diff**, and typecheck/lint keep a per-task
   incremental cache between attempts. Any narrowing that cannot be proven safe (a
   lockfile or build config in the diff, an unrecognised runner) silently becomes the
   full command — `GATE_SCOPE=full` turns it off entirely.
   - **Pass** → merge the branch into `main` → `Task = done`.
   - **Fail** → the raw stage output becomes *feedback*, the worktree is destroyed,
     and the task is requeued with that feedback in its next prompt.
6. **Retry / escalate** — exponential backoff up to `MAX_ATTEMPTS`. On exhaustion →
   `Task = failed` with the accumulated feedback preserved for a human.
   A run that was **cut off** (turn cap, timeout, an operator pressing Stop) or stopped
   by a **money cap** is not the same as a run judged wrong: its branch is kept, the next
   attempt resumes from those commits, and the task carries a handover report saying what
   landed, where it stopped and how to continue. Only work the gate rejected is thrown away.
7. **Blocked work is surfaced, not hung** — a task whose dependency failed is marked
   failed with "Blocked: a prerequisite task failed" instead of waiting forever.
8. **Work only a human can do is parked, not failed** — obtaining a bot token, developer
   access on a vendor portal, an app review, a verified domain, a payment method. The
   planner can flag such a task up front, and any agent can escalate mid-run by printing
   a `needs-human` block. The task lands in the **"Needs you"** lane with instructions
   (what, where, what to paste back), costs no retries, and keeps the branch it got to.
   Whatever the operator pastes back is sealed into the credential store, and the task —
   plus everything waiting on it — resumes. The rest of the plan runs around it meanwhile.
9. **Progress** — `project.progress = done / total`; cost and tokens roll up live.

## Spec-driven, greenfield and brownfield

Two artifacts live in the **target** repo, next to the code they govern:

- `spec/constitution.md` — the **governance layer**: standards every task is bound by.
  It is generated for a fresh repo, editable by a human, and injected into the *system*
  prompt of the planner and of every role agent (not into task text an agent can skim).
- `spec/changes/<slug>/proposal.md` — the **continuity layer**: for a change to an
  existing codebase, the planner writes a delta spec (what changes, what stays baseline,
  risks, rollback). It is committed **before any code**, and archived under
  `spec/changes/archive/` with the outcome when the change settles.

Point a project at an existing repository (`repoDir` on intake, or the "Existing repo"
field on the board) and the planner switches to **delta mode**: the current code is an
immutable baseline, it plans only the change, references real paths, and extends the
conventions already there instead of re-scaffolding. The repo is validated first — it
must be a git repo, on a branch, with a clean tree — and agents still work only in
worktrees, merging solely through a green gate. The orchestrator refuses to adopt its
own repository.

## Agent memory

Memory is written from **evidence, not self-report**: the files a merge actually
landed, the npm scripts the repo defines, which gate stage went red, what the policy
decided. An agent claiming "I refactored the parser" never becomes a fact; the diff does.

- **Semantic layer** — facts as edges of a bi-temporal knowledge graph
  (`subject —predicate→ object`). Each edge stores *valid time* (true in the world) and
  *transaction time* (learned / unlearned). A contradicting fact **invalidates** its
  predecessor instead of deleting it, so `recall({ asOf })` answers what the project
  believed at any past moment — "the repo used vitest until task 7, then jest".
- **Episodic layer** — what each attempt did and how it ended, so the next agent knows
  which dead end was already tried.
- **Recall is hybrid**: Postgres full-text + one hop of graph expansion around the
  matched entities + Qdrant vector search, fused by reciprocal rank. Embeddings are
  computed **locally** (transformers.js, all-MiniLM-L6-v2, 384-d) — the subscription
  offers no embeddings API and no data leaves the machine. Missing Qdrant degrades to
  lexical recall; memory never fails a task.

The recalled block is bounded and injected into the task prompt, and every write/recall
is recorded in the run transcript (`memory` events) so you can see what the agent knew.

## Credentials

Agents sometimes need a token (GitHub, npm, a test database) or an SSH key. Those are
stored through the board's **Credentials** page and handled as follows:

- **Sealed at rest** — AES-256-GCM with a master key that lives outside the database
  (`CREDENTIALS_KEY`). Without that key the credentials API is *disabled*, never
  downgraded to plaintext.
- **Write-only API** — values go in; only a mask (`ghp••••1a2b`) comes back. There is no
  endpoint that returns a stored secret.
- **Scoped** — per project (or shared across projects) and per role, mirroring the tool
  grants in the manifest: the security role can hold a key the frontend role never sees.
- **Delivered, not written down** — `env` credentials become environment variables of
  the agent process. An SSH key given as a *path* is used where it already lives; pasted
  key material is written to a `0600` file in a private temp dir **outside every
  repository** (so it cannot be committed) and deleted when the run ends. Git is pointed
  at it with `GIT_SSH_COMMAND`, leaving `~/.ssh/config` alone.
- **Redacted everywhere** — every value granted to a run is scrubbed from that run's
  transcript, gate output, feedback and memory, together with a shape-based pass that
  catches token formats the orchestrator never stored (`ghp_…`, `sk-ant-…`, private-key
  blocks, `https://user:token@host`).
- **Audited** — each grant is stamped (`lastUsedAt`, which run) and recorded in the run
  transcript by name.

`git push` stays blocked by the denylist until a human turns on **allow push** for a
specific project; that lifts the ban for that project only, and only for pushing.

## Controlling a run from the board

- **Stop** halts dispatch and kills the agents running right now. Whatever they
  committed stays on their task branches.
- **Resume** picks the project back up; a task whose branch survived continues from it
  instead of redoing (and re-paying for) the same work.
- **↻ retry** on a failed task revives it: attempts start over, it is granted a fresh
  allowance (the old spend stays on the record — the effective cap becomes
  `role cap + granted`), and it continues from its branch. Tasks that failed only
  because that one did ("Blocked: …") come back with it.
- **↻ Retry N failed** does the same for every failed task at once — the usual fix after
  one failure cascaded through the DAG.
- **⟲ Restart project** re-runs the whole plan. The plan, the runs and the telemetry are
  kept; this is "run it again", not "plan it again" (that is a new intake).

### Metrics

`GET /api/projects/:id/stats` (and the **Metrics** panel on the board) computes from the
run history, not from counters: runs and attempts, gate pass rate and which stage rejects
work most, how many runs were cut off at a limit, cost and tokens broken down **by role
and by model**, average cost per completed task, budget usage, elapsed vs. in-agent time —
and **how much was spent without producing a merge**, which is the number that tells you
whether the caps and the plan are sized right.
- A task stopped by a cap ends with a **handover report** in its feedback: the commits
  that landed and the files they touch, the gate state at that moment, the agent's last
  message, what the acceptance criteria still ask for, and the exact `git log` command to
  inspect the branch.

Sizing matters here. Caps live in `agents/manifest.json` (`power.maxTurns`,
`power.maxUsdPerTask` per role) and in `.env` (`MAX_TURNS`, `MAX_USD_PER_TASK`), and the
**planner is told what they are** so it splits work that cannot fit. The defaults are set
for real scaffolding work (80 turns / $4 per task for backend and frontend); lower them
if you want a tighter leash.

## Reliability (prod, not demo-ware)

- **Telemetry** — every run persists its transcript (stream-json events), gate results,
  `num_turns`, `duration_ms`, tokens in/out (cache included) and `total_cost_usd`
  straight from the CLI's result event.
- **Budgets** — per task and per project: attempts, turns, USD, wall-clock. The project
  budget is a **transactional counter** (`UPDATE … RETURNING`), so two agents finishing
  at the same moment can't both slip past the cap. It is checked before dispatch and
  again after each run.
- **Provider errors** — CLI non-zero exit / 429 / overload / stream truncation are
  classified *retryable* vs *fatal*; retryable ones back off, fatal ones fail fast with
  a reason (no silent hangs). Timeouts and aborts kill the process.
- **Snapshot recovery** — all state is in Postgres and jobs are durable in Redis. On
  boot the orchestrator reconciles: tasks left `running` are reset, their orphan
  worktrees are pruned, and everything in flight is re-enqueued (attempts are idempotent).
- **Single-writer locks** — every repo-mutating git operation (worktree create, merge,
  teardown) runs under a per-repo lock: a keyed mutex inside the daemon plus an atomic
  `mkdir` lock that also holds across processes, with stale takeover. Without it two
  agents finishing together race on `.git/index.lock`; measured on this repo, 3 of 4
  concurrent merges failed and left the target mid-merge.
- **Denylist** — dangerous commands are blocked by a **PreToolUse hook** the CLI runs
  before every Bash call (`backend/src/driver/deny-hook.mjs`, exit 2 = blocked), with
  patterns from `agents/manifest.json`. Each role also gets a scoped tool allow-set.
  A prompt saying "don't run rm -rf" is not a control; this is.

## Mapping to BOS modules

| BOS module | Where it lives here |
|---|---|
| **Runner** | `api/orchestrator` (attempt loop) + `queue/` (inline / BullMQ dispatchers) |
| **Agent engine** | `driver/` — swappable harness (claude CLI now; SDK/others later) |
| **Model router** | `agents/manifest.json` `power` per role (`model`, `modelByTier`, `fallbackModel`), read by `common/manifest.ts` |
| **Eval** | `runs` + gate results → per-role/per-model success & cost metrics |
| **Testing** | the gate's test stage + QA agents extending the test base |
| **Factory** | the whole spec → prod loop |

## Quick start (zero-setup demo)

The default demo runs fully in-memory with a deterministic **simulated agent** — no
Postgres, no Docker, no subscription spend — yet drives the real engine (planner →
dispatch → gate → policy → retries → budgets → live board).

```bash
cp .env.example .env        # optional; defaults work without it

# 1) API (NestJS) on :3000  (or API_PORT from .env)
cd backend && npm i && npm run start:api

# 2) Frontend (Vite) on :5173  (proxies /api + /socket.io to the API port from .env)
cd frontend && npm i && npm run dev
# open http://localhost:5173 → New project → watch the board run live
```

Checks:

```bash
cd backend  && npm run typecheck && npm run lint && npm test   # 161 tests
cd frontend && npm run build && npx playwright test            # 2 e2e specs
```

## Production path (Postgres + BullMQ)

```bash
docker compose --env-file .env -f infra/docker-compose.yml up -d   # postgres + redis + qdrant
cd backend && STORE=postgres QUEUE=bullmq MEMORY=hybrid npm run start:api   # migrations auto-run
```

State now survives restarts: kill the API mid-run and start it again — interrupted
tasks are reset, orphan worktrees pruned, queued jobs picked back up from Redis.

## Real agents (`RUNNER=claude`)

Requires the `claude` CLI logged in on a subscription (`claude` 2.1.x). No API key is
used; a stale `ANTHROPIC_API_KEY` is stripped from the agent's environment.

```bash
cd backend && npm run smoke:agent          # one real run, a few cents, prints the cost
STORE=postgres QUEUE=bullmq RUNNER=claude npm run start:api
```

Then submit a spec from the board (or Telegram). Each project gets a fresh git repo in
`workspace/<projectId>/` bootstrapped with the spec as its README, and agents build
into it task by task.

**The gate runs what the target repo defines.** A fresh repo only has the commit check;
as soon as a task adds `package.json` with `test`/`typecheck`/`lint`/`build` scripts,
every later task is gated by them. Keep that in mind when writing a spec: scripts the
repo can't actually run (e.g. a `typecheck` without TypeScript installed) turn into a
red gate and burn retries.

### Verified end-to-end

**Greenfield** — a small spec ("dependency-free slugify library with node:test tests")
on Postgres + BullMQ + `RUNNER=claude`:

| | |
|---|---|
| planner (opus) | 3-task DAG, $0.41 |
| agents | 3 runs (backend, qa, qa) in isolated worktrees, 1 attempt each |
| gate | `committed` + `npm test` green on every task → 3 merge commits on `main` |
| result | working library, **7 tests passing** in the produced repo |
| cost | **$0.94** total, ~55k input / ~7.8k output tokens, all persisted |

**Brownfield** — a change request ("add `slugifyUnique(text, taken)`") against that same
repo, with `MEMORY=hybrid`:

| | |
|---|---|
| planning | delta mode: proposal committed as `spec/changes/unique-slugs-…/proposal.md` before any code |
| agents | 3 tasks (2 in parallel), each extending existing files, 1 attempt each |
| memory | task 1 wrote 4 facts + 1 episode; tasks 2–3 recalled them (one hit came from the **vector** side) |
| result | `slugifyUnique` shipped, suite grew 7 → **13 tests**, proposal archived with "3/3 tasks merged" |
| cost | **$0.90** total |

## Telegram intake

```bash
# .env: TELEGRAM_BOT_TOKEN=... and TELEGRAM_ALLOWED_IDS=<your id>
cd backend && npm run start:tg
```

Send a spec as a message or upload a `.md`; the bot replies with the project id and a
board link. Only allowlisted user ids are accepted (an empty allowlist accepts nobody).

## Configuration

All of it lives in one repo-root `.env` (see `.env.example`) — the backend, the Vite
dev proxy and the Playwright runner all read the same file, so changing `API_PORT`
moves the whole stack. Ports for Postgres/Redis are configurable too, which matters on
a machine already running something on 5432/6379.

Status: **all six increments are done** — foundation, driver + engine, DB/migrations,
API + live board, frontend, production path (Postgres + BullMQ + snapshot recovery),
Telegram intake, real agent runs, single-writer locks, spec-driven brownfield workflow
and agent memory — all verified end to end. See `.claude/TASKS.md`.
