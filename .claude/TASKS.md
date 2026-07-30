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

## Инкремент 2 — Ядро бэка (Nest monorepo + driver + engine)
- [~] `backend/` Nest-monorepo: package.json, tsconfig, nest-cli.json, eslint/jest
- [~] `libs/entities` — TypeORM: Project, Task, Run, Event + data-source + первая миграция
- [~] `libs/common` — типизированный ConfigService, логгер, загрузка manifest, денилист
- [~] `libs/driver` — спавн `claude` CLI в git-worktree; парсер stream-json
      (токены/total_cost_usd/num_turns); классификация ошибок (retryable/fatal)
- [ ]   └─ fake `claude` бинарь + unit-тесты драйвера (success/429/exit!=0/обрыв)
- [ ] `libs/engine` — planner (DAG), supervisor-loop, gate (typecheck/lint/test/build),
      retry/budget-политика, worktree lifecycle (create/merge/destroy)
- [ ]   └─ unit-тесты: DAG-топосорт, retry→failed на MAX_ATTEMPTS, budget-каты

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
