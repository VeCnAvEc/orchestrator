---
name: backend
description: Backend patterns for the BOS stack — NestJS + TypeORM + Postgres + Redis/BullMQ. Use when implementing controllers/services/modules, queues, webhooks, DTOs, or wiring config. Followed by the backend, qa, and planner roles.
---

# Backend patterns — NestJS + TypeORM

Prod-ready, Spec-Driven. Thin controllers, logic in services, boundaries validated,
IO typed. Match the surrounding code's structure before inventing your own.

## Always do

- **Layering:** `Controller` (HTTP only) → `Service` (business logic) →
  `Repository`/`EntityManager` (data). No TypeORM queries in controllers; no HTTP
  concerns in services.
- **Modules:** one feature = one module (`projects`, `tasks`, `runs`, `orchestrator`).
  Export only what other modules need. Use DI, never `new Service()`.
- **DTOs + validation at the edge:** every request body/query is a class with
  `class-validator` decorators. Global pipe:
  `new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.
  Never bind a raw entity to a request body (mass-assignment — see security skill).
- **Config:** `@nestjs/config` with a validated schema; read env once via a typed
  config service, never `process.env.X` scattered in code.
- **Async everywhere:** all IO is `async/await`. No blocking calls on the event loop.
- **Errors:** throw Nest `HttpException` subclasses; one global exception filter
  shapes the response (no stack traces to clients). Domain errors ≠ HTTP errors —
  map them in the boundary.
- **Logging:** structured (pino/Nest logger) with a correlation id per request/run.
  Never log secrets or full agent transcripts with secrets in them.

## Queues (BullMQ) — the orchestrator's backbone

- One `Queue` per concern (`plan`, `task-run`, `gate`). Producers (`api`,
  `tg-listener`) enqueue; workers (`orchestrator`) consume.
- **Jobs are idempotent** — a job may run twice (retry, restart). Key by
  `taskId`/`runId`; guard against double-merge.
- **Finite retries:** `attempts: MAX_ATTEMPTS`, `backoff: { type:'exponential' }`.
  Exhaustion → move the task to `failed` in Postgres with feedback. Never infinite.
- **Concurrency cap** = `AGENT_CONCURRENCY` (each job may spawn a heavy CLI process).
- **Durability:** BullMQ state in Redis + domain state in Postgres are the snapshot;
  on boot, reconcile in-flight jobs (tear down orphan worktrees, requeue).

**Bad:**
```ts
// unbounded retry + logic in controller + raw body
@Post() create(@Body() body: any) { this.repo.save(body); queue.add('run', body, { attempts: 0 }); }
```
**Good:**
```ts
@Post()
create(@Body() dto: CreateProjectDto) { return this.projects.create(dto); }   // service owns it
// service:
await this.planQueue.add('plan', { projectId }, { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100 });
```

## Webhooks / external intake

- Verify origin/signature/allowlist **before** parsing (Telegram user-id allowlist,
  webhook secret header). Respond fast (`200`) and do work on a queue — never block
  the webhook on an agent run.

## How to test

- Every service has a unit test with the repo/queue mocked.
- `npm run typecheck && npm run lint && npm test` is the gate — code that doesn't
  pass it does not merge. Do not weaken types (`any`, `// @ts-ignore`) to pass.
