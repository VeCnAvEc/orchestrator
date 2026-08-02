# api-nestjs — the control plane is NestJS

**This overrides the spec and every task description.** The spec and some task text say
Fastify for `apps/api`. That decision was changed by the operator after planning. Wherever
a task says "Fastify", read "NestJS". Do not add Fastify to the repo, and if you find it
already there, replace it rather than layering NestJS on top.

Nothing else in the architecture moves: Rust still owns everything deterministic, Node still
owns I/O, and the division in the polyglot-monorepo skill is unchanged.

## What that means concretely

- **`@nestjs/core` + `@nestjs/platform-express`.** Do not use `@nestjs/platform-fastify` —
  the point of the change is to stand on the mainstream, best-documented path.
- **Modules, not a router file.** One module per bounded context (`venues`, `bots`,
  `journal`, `billing`, `funds`, `admin`), each with its controller, its service, and its
  own providers. A controller that reaches into another module's repository directly is a
  design error; go through that module's service.
- **DTOs with `class-validator`**, and a global `ValidationPipe` with `whitelist: true` and
  `forbidNonWhitelisted: true`. An unknown field in a request body is a rejected request,
  not a silently ignored one — this API takes trading parameters and credentials.
- **Dependency injection is how the ports arrive.** `ChainAdapter`, `VenueAdapter`, the
  engine client, the clock — all injected by token, so every test substitutes a fake without
  touching the code under test. No module may import a concrete adapter directly.
- **Config** through `@nestjs/config` with a schema validated at startup, read in one place
  per app. Reading `process.env` inside a service is a defect.
- **TypeORM** through `@nestjs/typeorm`. Migrations only, never `synchronize: true`, in any
  environment including tests.
- **Queues** through `@nestjs/bullmq`; a processor is a provider like any other and is
  tested by calling it directly, not by draining Redis.
- **Errors**: a global exception filter turning domain errors into the documented HTTP
  shape. A plan-entitlement failure is a `402` naming the plan that would grant it — see the
  spec; do not let it degrade into a generic `403`.
- **Websockets** via `@nestjs/websockets` for the live opportunity feed.

## Testing

Vitest, not Jest, to match the rest of the repo. Test a service by instantiating its class
with fakes; use `Test.createTestingModule` only where the wiring itself is what is under
test. The API's integration tests run migrations against a real Postgres and use fake
adapters — no network, no keys, no wall clock.

## Structure

```
apps/api/src/
  main.ts            bootstrap: validation pipe, exception filter, CORS, shutdown hooks
  app.module.ts      composition root
  config/            typed config module, validated at startup
  common/            filters, guards, interceptors, decorators
  <context>/         one module per bounded context
```

Enable shutdown hooks (`app.enableShutdownHooks()`), and make every long-running provider
(`OnModuleDestroy`) release what it holds — a control plane that ignores SIGTERM leaves
orphan work behind, which is exactly the failure this project has already been bitten by.
