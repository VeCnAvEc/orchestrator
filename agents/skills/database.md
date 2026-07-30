---
name: database
description: Database patterns for the BOS stack — PostgreSQL 16 + TypeORM (entities, migrations, transactions, money/token accounting). Use when adding/altering tables, writing queries, or handling cost/budget state. Followed by backend, planner, and qa roles.
---

# Database patterns — PostgreSQL + TypeORM

## Always do

- **Migrations, never `synchronize: true`.** Schema changes ship as generated,
  reviewed migrations (`npm run migration:generate`). `synchronize` is banned
  outside throwaway spikes — it silently drops data.
- **Explicit columns:** every column has a type, nullability, and default decided on
  purpose. `timestamptz` for time (UTC), never naive timestamps. `uuid` PKs
  (`gen_random_uuid()`).
- **Indexes:** index every FK and every column you filter/sort/join on
  (`task.projectId`, `task.status`, `run.taskId`). Add them in the migration, not
  later under load.
- **Constraints in the DB, not just the app:** FKs with sensible `ON DELETE`,
  `CHECK` for enums/ranges, `UNIQUE` for natural keys. The DB is the last line of
  integrity defense.
- **Parameterize** (see security skill): query builder with bound params; identifiers
  (sort/column) from an allowlist. Never string-concat user/agent input into SQL.
- **Transactions** for multi-write invariants (create run + decrement budget +
  update task) — use `dataSource.transaction()` / a `QueryRunner`. Money/budget
  check-then-act must be atomic (row lock / `SELECT … FOR UPDATE` or an advisory
  lock), or two concurrent runs double-spend.
- **Pagination always** (`take`/`skip`, `take ≤ 100`). No unbounded `find()`.

## Core schema (this project)

- `project` — id, name, spec (raw TZ), status, progress, budgetUsd, spentUsd, timestamps.
- `task` — id, projectId(FK), title, description, acceptance, status
  (`planned|queued|running|done|failed`), attempts, deps (jsonb / join),
  feedback (text), tokensIn, tokensOut, costUsd.
- `run` — id, taskId(FK), role, model, branch/worktree, status, numTurns,
  durationMs, tokensIn, tokensOut, costUsd, transcriptRef, gateResult(jsonb),
  startedAt/endedAt. (One task → many runs = retries.)
- `event` — id, runId(FK), ts, type, payload(jsonb) — the append-only telemetry log
  streamed to the UI.

## Money & tokens

- **Store cost as integer micro-USD** (`bigint`), not float. Sum in integers;
  format to `$` only at the API/UI edge. `project.spentUsd = Σ run.costUsd`.
- Tokens are integers (`bigint` for safety). Aggregate per task/project/role/model
  — that aggregation is the raw material for the Eval module.

**Bad:** `costUsd: float` + `synchronize: true` + `find()` with no limit.
**Good:** `@Column('bigint') costMicroUsd` + reviewed migration + paginated queries
+ budget update inside a transaction with a row lock.

## How to test

- Migrations run clean up **and** down on a fresh DB (`migration:run` then
  `migration:revert`). Repository methods have tests against a real Postgres (test
  container or the dev DB with a rolled-back transaction).
