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

## Инкремент 3 — API + очереди + realtime
- [ ] `apps/api` — Nest: intake (текст/`.md`), CRUD проектов/задач, read-модели,
      WebSocket-gateway (task.updated / run.event / project.progress)
- [ ] `apps/orchestrator` — BullMQ воркеры: plan-queue, task-run-queue, gate;
      reconcile на старте (snapshot recovery)
- [ ] Проводка бюджетов проекта (spentUsd, каты) в транзакциях

## Инкремент 4 — Frontend
- [ ] `frontend/` Vite+React+Tailwind+Framer; типизированный api-слой; WS-хук (TanStack Query)
- [ ] Страница Tasks (канбан, живые статусы, токены/$, фидбек)
- [ ] Страница Projects (прогресс-бар, cost-to-date, новый проект)
- [ ] Страница Run detail (транскрипт, результаты гейта, разбивка стоимости)
- [ ] Playwright e2e happy-path

## Инкремент 5 — Telegram + полировка
- [ ] `apps/tg-listener` — grammY, allowlist user id, spec → очередь
- [ ] Обработка ошибок провайдера e2e, тест снапшот-восстановления
- [ ] Прогон демо-ТЗ (мини-CRM/TaskManager в `workspace/`) от начала до конца

---

## Открытые решения (по умолчанию, можно переиграть)
- Redis+BullMQ (альтернатива — pg-boss). Целевой демо-проект — мини-CRM/TaskManager.
