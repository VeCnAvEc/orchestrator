---
name: frontend
description: Frontend patterns for the BOS stack — React + Vite + Tailwind + Framer Motion, talking to the NestJS API over REST + WebSocket. Use when building pages/components, state, live updates, or API wiring. Followed by the frontend and qa roles.
---

# Frontend patterns — React + Vite + Tailwind + Framer

Prod-ready, accessible, live. The UI is mostly a **live view** of orchestrator
state, so real-time correctness matters more than fancy widgets.

## Always do

- **Typed API layer:** one `api` module; typed request/response (share DTO types
  with the backend where possible). No `fetch` scattered in components.
- **Server state via a cache:** TanStack Query for REST (loading/error/refetch for
  free). Local UI state via `useState`/`useReducer`. Don't hand-roll fetch-in-
  `useEffect` with manual loading flags.
- **Live updates over WebSocket:** subscribe once (a provider/hook), map events
  (`task.updated`, `run.event`, `project.progress`) into the query cache. The
  board/telemetry update without polling. Reconnect with backoff; show a
  connection indicator.
- **Components:** small, typed props, no `any`. Presentational vs container split.
  Tailwind for styling (no inline style objects for layout); shared tokens for
  spacing/color.
- **Framer Motion:** animate list add/remove/reorder on the task board
  (`AnimatePresence`, `layout`) and status transitions — subtle, fast (150–250ms),
  never blocking interaction. Respect `prefers-reduced-motion`.
- **States:** every async view handles loading / empty / error explicitly. Money
  and tokens are formatted at the edge (`$0.0123`, `12.3k tok`), never raw floats.
- **Accessibility:** semantic elements, labels, focus states, keyboard nav on
  interactive controls; color is not the only status signal (add text/icon).

## Security (see the security skill)

- **Agent output is untrusted.** Task feedback, logs, and run transcripts come from
  LLM agents — render as text, or sanitize (DOMPurify) before any HTML. Never
  `dangerouslySetInnerHTML` on agent/spec content.
- **No tokens in `localStorage`/`sessionStorage`** — access token in memory, refresh
  in an httpOnly cookie handled by the API.

## The three pages (this project)

- **Tasks** — kanban: Planned · In progress · Done · Failed. Card = description,
  status, attempts, tokens, `$` cost, feedback (on done/failed). Live via WS.
- **Projects** — list with a progress bar (`done/total`), status, cost-to-date;
  "New project" (paste TZ text or upload `.md`).
- **Run detail** — live transcript stream, gate results (typecheck/lint/test/build),
  cost/token breakdown, timeline.

## How to test

- Component tests (Vitest + Testing Library) for logic-bearing components.
- Playwright e2e for the happy path (submit spec → see task appear → reaches
  done/failed). `npm run typecheck && npm run lint && npm run build` is the gate.
