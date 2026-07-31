# TASKS — BOS Orchestrator (WBS + статусы)

Легенда: `[ ]` todo · `[~]` in progress · `[x]` done · `[!]` blocked
Спека — `.claude/TZ.md`. Веду этот файл по мере работы.

---

## Инкремент 1 — Фундамент  ✅ done
- [x] Структура репо, README (spec), `.env.example`, `.gitignore`
- [x] `infra/docker-compose.yml` — postgres:16 + redis:7
- [x] `agents/manifest.json` — роли, права, model-роутер, бюджеты, денилист
- [x] `agents/skills/` — security, backend, frontend, database, testing, worktree-gate
- [x] `agents/roles/` — planner, backend, frontend, qa, security, validator
- [x] `.claude/TZ.md` + `.claude/TASKS.md`
- [x] git init + push в origin (VeCnAvEc/orchestrator)

## Инкремент 2 — Ядро бэка (driver + entities + engine)  ✅ done
- [x] `backend/` TS-проект: package.json, tsconfig, vitest
- [x] `src/entities` — TypeORM: Project, Task, Run, Event + data-source
- [x] `src/driver/denylist` — compile + guard (denylist > allowlist, deny-by-default)
- [x] `src/driver` — спавн `claude` CLI (prompt через stdin, strip API-ключа, timeout/abort);
      парсер stream-json (токены/total_cost_usd/num_turns/modelUsage); классификация
      ok/incomplete/retryable/fatal — **построено по реальному выводу CLI 2.1.220**
- [x] `src/driver/worktree` — git worktree lifecycle (create/merge/destroy/prune/reconcile)
- [x] fake `claude` бинарь + unit-тесты (success/max_turns/429/rate_limit/crash/timeout/abort)
- [x] первая TypeORM-миграция (SQL) + pg-mem round-trip тест схемы
- [x] `src/engine` — planner (DAG-парсинг+валидация), gate (typecheck/lint/test/build
      fail-fast + check-стадии), retry/budget-политика, supervisor `executeTask`, ports
- [x] **реальный прогон миграции на Postgres** (docker compose up → `migration:run`,
      + `test/postgres.integration.test.ts`: миграция и bigint-деньги на живой БД)

## Инкремент 3 — API + realtime + прод-путь (NestJS)  ✅ done
- [x] `src/api` — NestJS: intake (POST /api/projects, текст/`.md`), read-модели
      проектов/задач/прогонов/событий, bounded DTO-валидация
- [x] WebSocket-gateway (socket.io) — live `store` события (task/run/project/event)
- [x] in-memory store + event bus (zero-setup demo)
- [x] SimAgent/SimGate — детерминированная симуляция (без подписки/git)
- [x] `IStore` (полностью асинхронный) + DI-токен `STORE`; `StoreModule` выбирает
      реализацию по `STORE=memory|postgres` (DataSource + авто-миграции на старте)
- [x] TypeOrmStore — прод-персистентность (валидирован на pg-mem + на живом Postgres)
- [x] **бюджеты проекта в транзакции** — `addSpend` = атомарный `UPDATE … RETURNING`,
      конкурентные прогоны не проскакивают кап (тест на живом Postgres)
- [x] `Dispatcher`-шов: `InlineDispatcher` (in-process, bounded concurrency) и
      `TaskRunner` (BullMQ/Redis, durable, job-id на попытку) — один `execOneAttempt`
- [x] **snapshot recovery на старте** — `running`→`queued`, re-enqueue, снос осиротевших
      worktree (`pruneTaskWorktree`); тесты на уровне оркестратора
- [x] `RUNNER=claude` — реальный путь: bootstrap репо проекта в `workspace/<id>`,
      planner-агент → DAG, роль-агенты в git worktree, RealGate по скриптам целевого
      репо, live-транскрипт stream-json в стор
- [x] денилист как **PreToolUse-хук** CLI (`deny-hook.mjs`, exit 2 = блок) + tool
      allow-set роли из `agents/manifest.json`
- [x] `common/env.ts` (конфиг + .env без зависимостей), `common/manifest.ts`
      (model-роутер, бюджеты, системный промпт роли из skills)

## Инкремент 4 — Frontend  ✅ done
- [x] `frontend/` Vite+React+Tailwind+Framer; типизированный api-слой; WS live-store
- [x] Страницы Projects / Tasks (канбан) / Run detail (транскрипт, гейт, токены/$)
- [x] typecheck + prod-build зелёные; порт API берётся из корневого `.env`
- [x] Playwright e2e (2 теста) — зелёные против **прод-пути** (Postgres + BullMQ)

## Инкремент 5 — Telegram + полировка  ✅ done
- [x] `src/tg` — grammY-листенер, allowlist user id, текст/`.md` → intake API
- [x] Обработка ошибок провайдера e2e (429 → retry → merge) + тест снапшот-восстановления
- [x] `npm run smoke:agent` — один реальный прогон агента через worktree+gate
- [x] **Прогон демо-ТЗ реальными агентами** (`workspace/`): planner (opus) → 3 задачи →
      backend+qa агенты в worktree → гейт (`committed` + `npm test`) → merge; 3/3 done,
      7 тестов в целевом репо зелёные, $0.94 суммарно, всё в Postgres + BullMQ

---

## Что осталось за рамками (осознанно)
- Dynamic workflow: агент порождает подзадачи → planner вживляет их в DAG на лету
  (сейчас план строится один раз на intake).
- Qdrant/RAG-память агентов, мульти-нодовый воркер-пул, авторизация API.
