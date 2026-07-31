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

`memory + inline + sim` is the zero-setup demo; `postgres + bullmq + claude` is the
production daemon. Everything in between is valid — the engine never knows which.

## Repo layout

```
backend/                 NestJS + TypeORM + BullMQ (npm)
  src/api/               REST + WebSocket gateway, intake, read models
    orchestrator/        the loop: plan → dispatch → attempt → gate → merge/retry
                         sim.ts (simulated agent) · claude-runner.ts (real adapters)
                         workspace.ts (target repo bootstrap + gate stage resolution)
    store/               IStore + in-memory store + TypeOrmStore + DI module
    queue/               dispatcher seam: InlineDispatcher · TaskRunner (BullMQ)
  src/driver/            spawn `claude` CLI, parse stream-json, git worktrees,
                         denylist (compile/guard + deny-hook.mjs PreToolUse hook)
  src/engine/            planner, DAG, gate, retry/budget policy, supervisor, recovery
  src/entities/          TypeORM entities · src/migrations/ schema
  src/common/            config (.env loader) + agents/manifest.json loader
  src/tg/                grammY Telegram listener → intake API
  scripts/smoke-agent.ts one real agent run, end to end, for a few cents
frontend/                React + Vite + Tailwind + Framer Motion
  src/pages/             Projects · Tasks (kanban) · RunDetail
  e2e/                   Playwright specs driving the live board
agents/                  Agent roster: skills, roles, rights, "power" (models)
  manifest.json          role → skills + rights + model + budgets + denylist
infra/                   docker-compose (postgres + redis)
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
4. **Execute** — a role agent (backend/frontend/qa/security) runs in its **own git
   worktree/branch** off `main`. Isolation is enforced by git, not by the LLM. The
   role's system prompt, tool allow-set and model come from `agents/manifest.json`.
5. **Gate (deterministic)** — in the worktree: `committed → typecheck → lint → test →
   build`, fail-fast, running only the stages the target repo actually defines.
   - **Pass** → merge the branch into `main` → `Task = done`.
   - **Fail** → the raw stage output becomes *feedback*, the worktree is destroyed,
     and the task is requeued with that feedback in its next prompt.
6. **Retry / escalate** — exponential backoff up to `MAX_ATTEMPTS`. On exhaustion →
   `Task = failed` with the accumulated feedback preserved for a human.
7. **Blocked work is surfaced, not hung** — a task whose dependency failed is marked
   failed with "Blocked: a prerequisite task failed" instead of waiting forever.
8. **Progress** — `project.progress = done / total`; cost and tokens roll up live.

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
- **Denylist** — dangerous commands are blocked by a **PreToolUse hook** the CLI runs
  before every Bash call (`backend/src/driver/deny-hook.mjs`, exit 2 = blocked), with
  patterns from `agents/manifest.json`. Each role also gets a scoped tool allow-set.
  A prompt saying "don't run rm -rf" is not a control; this is.

## Mapping to BOS modules

| BOS module | Where it lives here |
|---|---|
| **Runner** | `api/orchestrator` (attempt loop) + `queue/` (inline / BullMQ dispatchers) |
| **Agent engine** | `driver/` — swappable harness (claude CLI now; SDK/others later) |
| **Model router** | `agents/manifest.json` `power.model` per role, read by `common/manifest.ts` |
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
cd backend  && npm run typecheck && npm run lint && npm test   # 100 tests
cd frontend && npm run build && npx playwright test            # 2 e2e specs
```

## Production path (Postgres + BullMQ)

```bash
docker compose --env-file .env -f infra/docker-compose.yml up -d   # postgres + redis
cd backend && STORE=postgres QUEUE=bullmq npm run start:api        # migrations auto-run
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

A real run of a small spec ("dependency-free slugify library with node:test tests")
on Postgres + BullMQ + `RUNNER=claude`:

| | |
|---|---|
| planner (opus) | 3-task DAG, $0.41 |
| agents | 3 runs (backend, qa, qa) in isolated worktrees, 1 attempt each |
| gate | `committed` + `npm test` green on every task → 3 merge commits on `main` |
| result | working library, **7 tests passing** in the produced repo |
| cost | **$0.94** total, ~55k input / ~7.8k output tokens, all persisted |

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

Status: **all five increments are done** — foundation, driver + engine, DB/migrations,
API + live board, frontend, production path (Postgres + BullMQ + snapshot recovery),
Telegram intake, and real agent runs verified end to end. See `.claude/TASKS.md`.
