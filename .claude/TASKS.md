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

## Инкремент 2 — Ядро бэка (driver + entities + engine)
- [x] `backend/` TS-проект: package.json, tsconfig, vitest (Nest-обвязка — в Инкр.3)
- [x] `src/entities` — TypeORM: Project, Task, Run, Event + data-source
- [x] `src/driver/denylist` — compile + guard (denylist > allowlist, deny-by-default)
- [x] `src/driver` — спавн `claude` CLI (prompt через stdin, strip API-ключа, timeout/abort);
      парсер stream-json (токены/total_cost_usd/num_turns/modelUsage); классификация
      ok/incomplete/retryable/fatal — **построено по реальному выводу CLI 2.1.220**
- [x] `src/driver/worktree` — git worktree lifecycle (create/merge/destroy/reconcile)
- [x] fake `claude` бинарь + 38 unit-тестов (success/max_turns/429/rate_limit/crash/timeout/abort) — зелёные
- [x] первая TypeORM-миграция (SQL) + pg-mem round-trip тест схемы
- [x] `src/engine` — planner (DAG-парсинг+валидация), gate (typecheck/lint/test/build
      fail-fast), retry/budget-политика, supervisor `executeTask` (worktree→agent→
      gate→policy→merge/destroy), ports для тестируемости
- [x]   └─ 73 unit-теста: DAG-топосорт/cycle/ready/blocked, retry→failed на cap,
      budget-каты, planner-валидация, gate fail-fast, supervisor happy/fail/retry
- [ ] реальный прогон миграции на Postgres (нужен docker up)

## Инкремент 3 — API + realtime (NestJS)
- [x] `src/api` — NestJS: intake (POST /api/projects, текст/`.md`), read-модели
      проектов/задач/прогонов/событий, bounded DTO-валидация
- [x] WebSocket-gateway (socket.io) — live `store` события (task/run/project/event)
- [x] in-memory store + event bus (zero-setup demo; TypeORM-адаптер = прод-своп)
- [x] OrchestratorService — планирует спеку и гоняет ДВИЖОК (executeTask/policy/gate)
      с bounded concurrency; телеметрия токенов/USD в стор
- [x] SimAgent/SimGate — детерминированная симуляция (без подписки/git): показывает
      provider-retry (429), gate-retry с фидбеком, security-fail после капа
- [x] API поднимается (ts-node, decorator-metadata), маршруты + WS работают
- [x] прод-своп (инфра, компилируется; запуск ждёт Redis/Postgres = виртуализация):
      `IStore` интерфейс (StoreService реализует), `engine/reconcile.planRecovery`
      (snapshot-recovery, unit-тесты), `queue/task-runner` (BullMQ Queue+Worker+
      reconcile, bounded concurrency, retry-re-enqueue), реальный claude-драйвер
      адаптер (ClaudeAgent/RealGate/RealWorktree) + тест через fake-бинарь
- [x] TypeOrmStore (async Postgres persistence) — валидирован на pg-mem (CRUD +
      агрегация + событийная шина); осталась провязка в live-loop (await-рефактор)
- [ ] активация прод-пути: DataSource + await-store в оркестраторе, старт TaskRunner
      с reconcile (нужен Redis/Postgres = виртуализация для Docker)
- [ ] бюджеты проекта в транзакциях (прод-путь)

## Инкремент 4 — Frontend  ✅ (собирается, работает live)
- [x] `frontend/` Vite+React+Tailwind+Framer; типизированный api-слой; WS live-store
      (socket.io, патчит стор без поллинга); vite-proxy на :3000
- [x] Страница Projects (карточки, прогресс-бар, cost/tokens, «New project» с
      вставкой ТЗ / загрузкой .md / бюджетом)
- [x] Страница Tasks (канбан Planned/In progress/Done/Failed, живые статусы с Framer,
      попытки, токены/$, фидбек на done/failed)
- [x] Страница Run detail (список прогонов-попыток, модель, outcome, токены/$/turns,
      стадии гейта, транскрипт событий)
- [x] typecheck + prod-build зелёные; e2e-flow проверен через API (6/7 done, 1 failed,
      provider-retry + gate-retry + security-fail)
- [x] Playwright e2e (`@playwright/test`): 2 теста зелёные в реальном Chromium —
      intake→live-run→security-fail(IDOR)→cost; webServer поднимает API+Vite

## Инкремент 5 — Telegram + полировка
- [ ] `apps/tg-listener` — grammY, allowlist user id, spec → очередь
- [ ] Обработка ошибок провайдера e2e, тест снапшот-восстановления
- [ ] Прогон демо-ТЗ (мини-CRM/TaskManager в `workspace/`) от начала до конца

---

## Открытые решения (по умолчанию, можно переиграть)
- Redis+BullMQ (альтернатива — pg-boss). Целевой демо-проект — мини-CRM/TaskManager.
