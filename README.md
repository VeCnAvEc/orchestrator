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
> (typecheck → lint → test → build). No LLM self-assessment decides "done".

---

## Architecture

```
                         React + Vite + Tailwind + Framer   (apps/web)
                                     │  REST + WebSocket
                                     ▼
                          NestJS API + WS gateway            (apps/api)
                                     │  enqueue jobs
             ┌───────────────────────┼───────────────────────┐
             ▼                       ▼                        ▼
      PostgreSQL 16            Redis 7 + BullMQ          Telegram bot        (apps/tg-listener)
   (projects, tasks,        (task queue, retries,        (spec intake →
    runs, events, cost)      concurrency, pub/sub)         enqueue)
             ▲                       │
             │                       ▼
             │            Orchestrator daemon               (apps/orchestrator)
             │      planner → supervisor loop → gate
             │                       │  spawns
             │                       ▼
             └──────────  claude CLI agents in git worktrees  (libs/driver)
                          workspace/<project>/  (target repo)
```

## Repo layout

```
backend/                 NestJS monorepo (npm)
  apps/
    api/                 REST + WebSocket gateway; spec intake; read models
    orchestrator/        BullMQ workers: planner, supervisor, gate, budgets
    tg-listener/         grammY Telegram bot → enqueue specs
  libs/
    driver/              spawn `claude` CLI in a worktree; parse stream-json
    engine/              planner, supervisor, gate, retry/budget policy
    entities/            TypeORM entities (shared) + migrations
    common/              config, dto, logging, denylist
frontend/                React + Vite + Tailwind + Framer Motion
  src/pages/             Tasks · Projects · RunDetail
agents/                  Agent roster: skills, roles, rights, "power" (models)
  manifest.json          role → skills + rights + model + budgets
  skills/                backend · frontend · database · security · testing · worktree-gate
  roles/                 per-role system-prompt fragments
infra/                   docker-compose (postgres+redis), nginx
workspace/               git repos the orchestrator builds INTO (gitignored)
```

## The orchestration loop (goal + loop + dynamic workflow)

1. **Intake** — a spec arrives (md file / frontend text or upload / Telegram). A
   `Project` row is created; the raw spec is stored.
2. **Plan** — the *planner* agent (`claude` CLI, structured output) turns the spec
   into a **DAG** of atomic `Task`s with dependencies and an `acceptance` note
   each. Stored as `planned`.
3. **Supervise (loop)** — the supervisor enqueues every task whose deps are
   satisfied. BullMQ runs up to `AGENT_CONCURRENCY` in parallel.
4. **Execute** — a role agent (backend/frontend/qa/security) runs in its **own git
   worktree/branch**. Isolation is enforced by git, not by the LLM.
5. **Gate (deterministic)** — in the worktree: `typecheck → lint → test → build`.
   - **Pass** → merge branch → `Task = done`.
   - **Fail** → capture gate output as *feedback*, destroy the worktree, requeue
     the task with the feedback appended to its prompt.
6. **Retry / escalate** — retry with backoff up to `MAX_ATTEMPTS`. On exhaustion
   → `Task = failed` with the accumulated feedback preserved.
7. **Dynamic workflow** — an agent may emit new subtasks (e.g. "extract module
   X"); the planner grafts them into the DAG. The loop ends when the DAG is
   drained or the project budget is exhausted.
8. **Progress** — `project.progress = done_tasks / total_tasks` (weighted).

## Reliability (prod, not demo-ware)

- **Telemetry** — every run persists transcript, gate results, `num_turns`,
  `duration_ms`, tokens in/out, and `total_cost_usd` (from the CLI result event).
- **Budgets** — per task and per project: max attempts, max turns, max USD, max
  wall-clock. Enforced before dispatch *and* re-checked mid-run.
- **Provider errors** — CLI non-zero exit / 429 / overload / stream truncation are
  classified as *retryable* vs *fatal*; retryable ones back off, fatal ones fail
  fast with a clear reason (no silent hangs).
- **Snapshot recovery** — all state lives in Postgres; jobs are durable in Redis.
  On restart the daemon reconciles: in-flight worktree runs are torn down and
  their tasks requeued (idempotent).
- **Denylist** — agents run with a command denylist (see `agents/skills/security.md`)
  and a scoped tool allow-set per role.

## Mapping to BOS modules

| BOS module | Where it lives here |
|---|---|
| **Runner** | `apps/orchestrator` supervisor + `libs/driver` (role-aware runs) |
| **Agent engine** | `libs/driver` — swappable harness (claude CLI now; SDK/others later) |
| **Model router** | `agents/manifest.json` `power.model` per role/usecase |
| **Eval** | `runs` + gate results → per-role/per-model success & cost metrics |
| **Testing** | gate's test stage + agents extending the test base |
| **Factory** | the whole spec → prod loop |

## Quick start (zero-setup demo)

The default demo runs fully in-memory with a deterministic **simulated agent** — no
Postgres, no Docker, no subscription spend — yet drives the real engine (planner →
supervisor → gate → policy → retries → budgets).

```bash
# 1) API (NestJS) on :3000
cd backend && npm i && npm run start:api

# 2) Frontend (Vite) on :5173  (proxies /api + /socket.io to the API)
cd frontend && npm i && npm run dev
# open http://localhost:5173 → New project → watch the board run live
```

Backend tests + typecheck:

```bash
cd backend && npm run typecheck && npm test     # 73 tests: driver, engine, schema
```

## Production path (real agents + Postgres)

```bash
docker compose -f infra/docker-compose.yml up -d   # postgres + redis
cd backend && npm run migration:run                # apply the schema
# swap SimAgent → the claude CLI driver, in-memory store → TypeORM (see roadmap)
```

Status: **Increments 1–4 done** — foundation, agent driver, engine, DB/migrations,
NestJS API + live WebSocket board, React frontend. Next: BullMQ workers + TypeORM
adapter (prod), Telegram intake, real-agent run. See `.claude/TASKS.md`.
