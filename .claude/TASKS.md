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

## Инкремент 6 — Параллелизм, spec-driven brownfield, память  ✅ done
- [x] **Single-writer lock на целевой репозиторий** — `common/mutex.ts` (keyed mutex) +
      `driver/repo-lock.ts` (атомарный mkdir-лок, живёт и между процессами, перехват
      протухшего). Все git-операции worktree под ним. Гонка воспроизведена до фикса:
      3 из 4 параллельных мержей падали и оставляли репо в MERGE_HEAD
- [x] **Constitution** (governance) — `spec/constitution.md` в целевом репо, генерится
      при bootstrap, идёт в *системный* промпт планировщика и каждого роль-агента
- [x] **Delta-спеки / brownfield** (continuity) — intake принимает `repoDir`
      существующего репо: валидация (git, ветка, чистое дерево, не сам оркестратор),
      база-ветка любая (`master`/`develop`), планировщик в режиме `delta` (текущий код —
      неизменяемый baseline), `spec/changes/<slug>/proposal.md` коммитится ДО кода,
      по завершении — архив с исходом в `spec/changes/archive/`
- [x] **Память агентов** — би-темпоральный граф фактов в Postgres (valid time +
      transaction time, противоречие ⇒ инвалидация, `recall({asOf})`), эпизоды прогонов,
      гибридный recall: full-text + hop по графу + Qdrant, слияние reciprocal-rank.
      Эмбеддинги локальные (transformers.js, all-MiniLM-L6-v2, 384) — API эмбеддингов
      на подписке нет и данные никуда не уходят. Пишется из evidence, не из самоотчёта
- [x] Фронт: поле «Existing repo» в интейке + бейдж `delta` на карточке проекта
- [x] 128 тестов зелёные (память на живом Postgres+Qdrant, brownfield, локи), lint как
      реальная стадия гейта
- [x] **Живой brownfield-прогон**: change request против собранного ранее slugify-репо →
      delta-план, proposal в репо, 3 задачи (2 параллельно) расширили существующий код,
      7 → 13 тестов, задачи 2–3 подняли факты из памяти (одно попадание — векторное),
      $0.90

## Инкремент 7 — Креденшиалы для агентов  ✅ done
- [x] `common/secret-box.ts` — AES-256-GCM, мастер-ключ из `CREDENTIALS_KEY`
      (или файла); без ключа API креденшиалов **выключается**, а не хранит в открытом
- [x] `common/redact.ts` — редакция выданных значений (+ их url/base64/json-вариантов)
      и «по форме» (ghp_/sk-ant-/AKIA/private key/`https://user:token@host`)
- [x] `credentials/` — хранилище (скоуп проект|глобал, роли, ротация вместо теней,
      аудит `lastUsedAt`/`lastUsedRunId`), API write-only (наружу только маска)
- [x] Выдача в прогон: env-переменные процесса агента; SSH-ключ путём (используется на
      месте) или вставленным материалом (файл 0600 во временной папке **вне репозитория**,
      удаляется после прогона) через `GIT_SSH_COMMAND`
- [x] `allowPush` на проект: снимает бан денилиста на `git push` только для него,
      через exempt-список в PreToolUse-хуке
- [x] Редакция вшита в цикл: транскрипт, гейт, фидбек, память
- [x] Фронт: страница Credentials (write-only, скоупы, роли) + тумблер push на проекте
- [x] 153 теста; живой прогон: секрет доехал до агента (аудит + `lastUsedAt`),
      сырого значения нет ни в одном событии/задаче/факте/эпизоде БД

## Инкремент 8 — Управление прогоном и сохранность работы  ✅ done
Повод: реальный brownfield-прогон дал 1/12 — оба скаффолда упёрлись в `--max-turns 40`
(`outcome=incomplete`, 41 ход), их работа выбрасывалась вместе с worktree, повтор начинал
с нуля и добивал кап `$2` → две задачи `failed`, остальные девять — каскадом «Blocked».
- [x] **Работа обрубленного прогона сохраняется**: `discardWorktree` (ветка живёт),
      `createWorktree` подхватывает существующую ветку (`resumed: true`), в фидбек —
      «тебя обрубили, твои коммиты уже на ветке, продолжай с них»
- [x] То же при **упоре в деньги**: `PolicyDecision.budgetStop` → ветка сохраняется
- [x] **Handover-отчёт** при остановке по капу: какие коммиты легли и какие файлы задеты
      (читается с ветки), состояние гейта, последнее слово агента, что осталось по
      acceptance, команда `git log` для разбора и как продолжить
- [x] **Стоп/возобновление проекта**: `POST /api/projects/:id/stop|resume`, живые агенты
      убиваются через AbortSignal драйвера, очередь паркуется в `planned`, диспатч и
      settle уважают статус `paused`; кнопка ■ Stop / ▶ Resume на доске
- [x] **Лимиты соразмерны работе**: backend/frontend 80 ходов / $4, qa 50 / $2.5;
      планировщику сообщаются каки, чтобы он не планировал «заскаффолдить всё» одной задачей
- [x] 158 тестов; стоп/резюм и сохранение работы проверены и на живом стеке

## Инкремент 9 — Управление и метрики на доске  ✅ done
- [x] **Воскрешение задачи** `POST /api/tasks/:id/retry` — попытки с нуля, задаче даётся
      новый лимит средств (`budgetBoostMicroUsd`, эффективный кап = кап роли + выдано),
      прошлые траты остаются в истории; продолжает с сохранённой ветки
- [x] Каскад лечится сам: вместе с задачей оживают те, кто упал только из-за неё
- [x] `POST /api/projects/:id/retry-failed` — оживить все упавшие одной кнопкой
- [x] `POST /api/projects/:id/restart` — прогнать весь план заново (история сохраняется)
- [x] `GET /api/projects/:id/stats` — метрики из истории прогонов: прогоны/попытки,
      pass-rate гейта и какая стадия чаще режет, сколько прогонов обрублено лимитом,
      деньги и токены **по ролям и моделям**, средняя цена выполненной задачи,
      использование бюджета, время общее / внутри агентов, и **сколько потрачено впустую**
- [x] Фронт: панель Metrics, ↻ retry на карточке упавшей задачи, ↻ Retry N failed,
      ⟲ Restart project, ■ Stop / ▶ Resume
- [x] 161 тест; оживление и метрики проверены на живом стеке

## Инкремент 10 — UX оркестратора, честные бюджеты, скорость  ✅ done
Повод: первый полный прогон реального ТЗ (Dota Match Tracker, 29/29 задач, $88.65)
показал, где оркестратором **неудобно управлять** и где он **медленный**. Полный
перечень — `.claude/NEXT-PHASE.md` (пункты 0a/0b и #1–#14), там же спеки каждого.

- [x] **0a** `ensureRepoDeps` хешировал только корневой `package.json` — деп, добавленный
      в под-пакет npm-workspace, не триггерил переустановку и общий `node_modules` протухал
- [x] **0b** после мержа рабочее дерево главного репо оставалось рассинхронизированным
      с HEAD (файлы числились удалёнными) — `git checkout -- .` в конце цикла мержа
- [x] **#1/#2/#3** на задаче видны все отправленные промпты (по одному на попытку) с
      финальной ценой (у идущего прогона цены нет), их количество, и «как задача была
      сделана» — собственная сводка агента вместо fix-this фидбека при успехе
- [x] **#4** CRUD скиллов (`agents/skills/*.md`) через API + страница Skills
- [x] **#5** удаление проекта каскадом (`DELETE /api/projects/:id`), репо сносится только
      если лежит под `workspaceDir` — чужой brownfield-репозиторий не трогаем
- [x] **#6** встроенный ассистент по задаче: контекст задачи (спека, прогоны, фидбек) →
      одноразовый read-only прогон CLI (`--allowed-tools ""`), чат-панель на задаче
- [x] **#7** живые обновления по всем переходам (статус задачи, старт/финиш прогона,
      цена промпта, прогресс проекта) — без перезагрузки
- [x] **#8** ребрендинг: ни одного «BOS» в том, что видит пользователь
- [x] **#9** поднятие бюджета проекта на лету (`PATCH /:id/policy` + контрол на доске);
      задачи, упавшие по капу, после этого оживают через retry-failed
- [x] **#10** приоритет задачи + **6 тиров сложности** (`engine/complexity.ts`): тир задаёт
      и деньги, и ходы; честная оценка «всё вместе может стоить ~$N при бюджете $M» —
      предупреждение, но никогда не блокировка. Плюс авто-эскалация тира, когда задача
      реально двигается (новые коммиты на ветке), и не двигает — когда крутится вхолостую
- [x] **#11** планировщику предписано держать ширину DAG: зависимость только настоящая,
      независимые ветки параллельны (цепочка обесценивает `AGENT_CONCURRENCY`)
- [x] **#12** скорость гейта: стадия тестов только по диффу ветки (`vitest related` /
      `jest --findRelatedTests`), кэш typecheck/lint на задачу в `.git/bos-gate-cache/<id>`
      (отсюда стабильный путь worktree), любое сужение откатывается к полной команде,
      `GATE_SCOPE=full` выключает; плюс выбор модели по тиру (`power.modelByTier`)
- [x] **#13** роль `designer` (свой промпт + скилл дизайна, `frontend/**`, работает поверх
      готового UI) и эксперимент с fable на planner/designer/security — у каждого
      `power.fallbackModel`, чтобы экспериментальная модель не могла застрять задачу
- [x] **#14** полоса «нужен человек»: статусы `needs_human`, колонка `humanRequest`,
      протокол эскалации ` ```needs-human ` в промпте каждой роли, `POST /tasks/:id/resolve`
      (вставленный секрет запечатывается в хранилище креденшиалов), колонка «🖐 Needs you»
- [x] Попутно: `TypeOrmStore.patchTask` молча терял `complexity`/`priority`/
      `progressCommits` — смена тира и авто-эскалация работали только в in-memory сторе
- [x] 221 тест зелёный (последовательно), typecheck + lint чисто, миграция на живом
      Postgres 16, полоса «нужен человек» прогнана в браузере end-to-end

---

## Что осталось за рамками (осознанно)
Ни один из пунктов ниже никогда не был запланирован — это осознанные отказы, а не долг.

- Dynamic workflow: агент порождает подзадачи → planner вживляет их в DAG на лету
  (сейчас план строится один раз на intake). Единственный пункт ТЗ (`TZ.md` §3.7),
  который так и не построен.
- Provider-agnostic: второй драйвер `AgentPort` (OpenAI/Ollama/Codex CLI) — шов есть,
  реализации нет; нужен для честного сравнения «модель vs harness».
- Eval-набор для самого харнесса (данные уже копятся в `runs`), мульти-нодовый
  воркер-пул, авторизация API.
- Доступ агентов к серверам/деплою (вариант «SSH на прод»): нужен escalation-контур
  с подтверждением человеком на необратимые действия — сознательно не делали.
  Инкремент 10 (#14) построил половину нужного механизма: задача умеет парковаться
  на человеке, отдавать ему инструкции и принимать ответ обратно через креденшиалы.
