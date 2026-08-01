# Stash — Project Spec

## 1. Goal
A personal inbox for links and notes. You forward a link or type a note to **your own
Telegram bot**; it appears instantly in a web inbox where you can tag it, search it, and
archive it when you are done with it. Nothing else — no accounts, no sharing, no feeds.

This is a greenfield project. Build it end to end: storage, HTTP API, the Telegram ingest
worker, the web UI, and tests. Everything must typecheck, lint, test and build green.

## 2. Stack (fixed — do not substitute)
- **Repo:** one npm workspace root with two packages: `backend/` and `frontend/`. Node 22 LTS.
- **Backend:** Fastify + TypeScript. No ORM, no database server (see §4).
- **Telegram:** grammY, long polling.
- **Frontend:** React + Vite + TypeScript + Tailwind CSS.
- **Tests:** Vitest in both packages. `jsdom` + `@testing-library/react` for component tests.
- **Lint:** ESLint flat config. **Typecheck:** `tsc --noEmit`.
- The repo root must define `typecheck`, `lint`, `test` and `build`, each delegating to every
  workspace that defines it. These four are the quality gate — nothing merges without them.

## 3. Telegram — and the one step no agent can do
Ingest works through a bot **the human owner must create**: only a person can talk to
[@BotFather](https://t.me/BotFather), create a bot and receive its token. No agent can
self-serve this, and there is no sandbox or test bot to fall back on.

So: treat obtaining `TELEGRAM_BOT_TOKEN` as work for the operator, not for you. Build
everything around it — the ingest worker, its parsing, its tests — against a **mocked
client**, and let the human supply the token when it is time to actually run the bot.
Do not invent a fake token, do not stub the bot away, and do not block the rest of the
project on it.

**Hard requirement:** all Telegram access sits behind one injected port
(`TelegramClient`, e.g. `onMessage(handler)` / `sendMessage(chatId, text)`). Every test
uses a fake implementation over local fixtures. Tests and `build` must pass **with no
network and no token**.

Only messages from the chat ids in `TELEGRAM_ALLOWED_IDS` (comma-separated) are ingested;
anything else is ignored silently. An empty list means ingest nothing.

## 4. Storage (deliberately boring)
Persist to a single JSON file (`STASH_DATA_FILE`, default `./data/stash.json`) behind one
injected port, `StashStore`. No SQLite, no Postgres, no native modules — the point of this
project is the flow, not the database, and a store with zero install risk keeps the test
suite hermetic.

Requirements that are not negotiable:
- **Atomic writes** — serialize to a temp file in the same directory, then `rename` over the
  target. A crash mid-write must never leave a truncated or empty `stash.json`.
- **Serialized writes** — concurrent `create`/`update` calls must not lose an item. One
  in-process write queue (or an equivalent) is enough; prove it with a test that fires ~50
  concurrent creates and asserts all 50 survive.
- A missing or empty data file is an **empty inbox**, not a crash.
- Tests point `STASH_DATA_FILE` at a temp directory and clean up after themselves.

### Item shape
- `id` — uuid.
- `kind` — `"link" | "note"`.
- `url` — string, present iff `kind === "link"`.
- `title` — string. For a link: the page title when it could be resolved (§5), else the
  hostname. For a note: the first line, trimmed to 80 chars.
- `text` — the full original message text (may be empty for a bare link).
- `tags` — string array, lowercase, deduped, no leading `#`.
- `source` — `"telegram" | "web"`.
- `createdAt` — ISO-8601 UTC string.
- `archivedAt` — ISO-8601 UTC string or `null`.

## 5. Ingest rules (pure, and unit-tested as such)
Parsing a raw message into an item must be a **pure function** with no IO, tested directly:

- A message whose first token is an `http(s)://` URL is a **link**; the rest is its `text`.
- Anything else is a **note**.
- `#hashtags` anywhere in the message become `tags` and are stripped from `title`
  (`#Read-Later` → `read-later`). Duplicates collapse. A message with no hashtags gets `[]`.
- Whitespace collapses; an empty message produces nothing (the worker ignores it).

Link titles are resolved through a second injected port, `TitleFetcher`, with a **2-second
timeout**. A failure, a timeout or a non-HTML response is not an error: fall back to the
URL's hostname. In tests `TitleFetcher` is always a fake — **no live HTTP anywhere in the
suite**.

## 6. Backend API
All routes under `/api`, JSON in and out, validated (reject unknown fields, 400 with a
readable message). Newest first everywhere.

- `GET /api/items?q=&tag=&archived=false&limit=50` — list. `q` matches `title` and `text`,
  case-insensitive substring. `tag` filters by exact tag. `archived` is `true|false|all`.
- `POST /api/items` — create from the web UI (`{ text, tags? }`, `source: "web"`), running
  the same §5 parsing as Telegram. Returns the created item, 201.
- `PATCH /api/items/:id` — edit `title` and/or `tags`. 404 on unknown id.
- `POST /api/items/:id/archive` and `POST /api/items/:id/unarchive` — toggle `archivedAt`.
- `DELETE /api/items/:id` — remove. 404 on unknown id.
- `GET /api/tags` — every tag in use with its live count, most used first.
- `GET /api/health` — `{ ok: true, items: <count>, telegram: "connected" | "no-token" }`.
  This is how the operator sees whether the bot is actually wired up.

Errors are `{ error: { message } }` with a correct status code. Never leak a stack trace.

## 7. Frontend
Typed API client, no `any` at the boundary. Vite dev server proxies `/api` to the backend.

- **Inbox** — the list of items. Each row: title (a link opens in a new tab), its tags as
  chips, relative time ("2 hours ago"), and archive / delete actions.
- **Search** — a text box filtering by `q`, debounced.
- **Tag rail** — the tags from `GET /api/tags` with counts; clicking one filters, clicking
  again clears.
- **Archived view** — a toggle between inbox and archive.
- **Quick add** — a single input that accepts the same syntax as Telegram (a URL or a note,
  `#tags` inline) and posts to `POST /api/items`.
- **Every state is designed, not accidental:** loading, empty inbox, empty search result,
  API unreachable. Render all agent/remote text as plain text — never `dangerouslySetInnerHTML`.
- A small banner when `GET /api/health` reports `telegram: "no-token"`, telling the operator
  the bot is not connected yet. This must never look like an error — it is a pending step.

## 8. Design pass (a task of its own)
After the UI works, it gets a dedicated design pass — this project is judged on how it
looks, not only on whether it renders:

- Real **design tokens** (colour ramp, type scale, 4px spacing rhythm, radii, two shadows,
  two motion durations) defined once in the Tailwind theme, not sprinkled per component.
- Clear hierarchy: one primary action, a readable list at a glance, generous whitespace.
- Consistent component states (hover / focus-visible / active / disabled / loading / empty).
- **Responsive** — usable on a phone; the tag rail collapses rather than squeezing the list.
- **Light and dark**, both deliberate, driven by `prefers-color-scheme`.
- Accessible: text contrast ≥ 4.5:1, a visible focus ring on everything interactive, real
  semantic elements, `prefers-reduced-motion` respected.

## 9. Testing (this is the acceptance gate)
- **Unit:** §5 message parsing (link vs note, hashtags, dedupe, empty input, title fallback)
  as a pure function over fixtures — this is the densest test target in the project.
- **Unit:** search/filter/sort logic over fixture items.
- **Store:** atomic write survives a simulated mid-write crash; ~50 concurrent creates all
  survive; a missing file reads as an empty inbox.
- **API integration:** the real Fastify app over a temp data file — create → list → filter by
  `q` and `tag` → archive → the archived item leaves the default list → delete → 404 after.
- **Ingest integration:** the worker over the **fake** `TelegramClient` and `TitleFetcher` —
  an allowed chat produces an item, a disallowed chat produces nothing, a title-fetch timeout
  falls back to the hostname.
- **Frontend components:** the empty inbox and a populated list render as expected.
- `typecheck`, `lint`, `test` and `build` green in both packages, **offline, with no token**.

## 10. Acceptance criteria
- [ ] Root `npm run typecheck|lint|test|build` all green, with no network and no token set.
- [ ] Message parsing is a pure, directly unit-tested function; hashtags become tags and
      leave the title.
- [ ] The store writes atomically and loses nothing under ~50 concurrent creates.
- [ ] `GET /api/items` filters correctly by `q`, `tag` and `archived`.
- [ ] Archiving removes an item from the default list and it comes back under `archived=true`.
- [ ] The ingest worker honours `TELEGRAM_ALLOWED_IDS` and works entirely against fakes in tests.
- [ ] `GET /api/health` reports `telegram: "no-token"` when no token is configured, and the
      UI shows that as a pending step rather than as an error.
- [ ] The UI has designed loading / empty / error states and works in light and dark on a phone.
- [ ] `README.md` says how to run it, including that the operator must create the bot.

## 11. Out of scope
Accounts and auth, multi-user, sharing, full-text search engines, browser extensions,
mobile apps, Playwright/e2e, Docker, any database server, deploying anything.

## 12. Notes for the agents
- Keep the three ports (`StashStore`, `TelegramClient`, `TitleFetcher`) tiny and injected.
  Every one of them has a fake used by the tests; no test may touch the network or a real bot.
- The backend, the frontend and the ingest worker are **independent** once the item shape and
  the store port exist — they do not need each other's code to be written first.
- Do not fake, stub away, or work around the missing Telegram token. Build against the port,
  and leave getting the token to the human who owns the bot.
- Small commits, honest gate. Never weaken a test or a type to make something pass.
