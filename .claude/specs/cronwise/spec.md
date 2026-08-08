# Cronwise — a cron expression toolkit (library + CLI)

A small, dependency-free TypeScript package that parses cron expressions, explains them in
plain English, and computes when they fire. It ships as a library and as a CLI.

Everything in this project is pure computation over strings and dates. There is **no**
network access, **no** database, **no** HTTP server, **no** browser UI, **no** authentication,
and **no** external account, token, domain or approval of any kind. Every task in the plan
must be completable end to end by an agent with only the repo and a Node toolchain.

## Runtime and layout

- TypeScript 5, Node 20+, ESM (`"type": "module"`).
- **Zero runtime dependencies.** Dev dependencies are limited to typescript, vitest, eslint
  and their typings.
- ONE npm package at the repository root. There is no `backend/` and no `frontend/` directory.
  Library sources live in `src/`, the CLI entry in `src/cli.ts`, tests next to their subject as
  `src/**/*.test.ts`.
- Public API is re-exported from `src/index.ts`.

## Quality gate (must exist from the very first task)

The root `package.json` must define all four, and every later task is held to them:

- `typecheck` → `tsc --noEmit`
- `lint` → `eslint src`
- `test` → `vitest run`
- `build` → `tsc -p tsconfig.build.json`

`tsconfig.json` runs in `strict` mode. No `any`, no `@ts-ignore`, no `eslint-disable` used to
get the gate green.

## Functional requirements

### 1. Parsing

`parse(expr: string): CronExpression` accepts a standard 5-field expression
`minute hour day-of-month month day-of-week` supporting:

- `*`, single values, lists (`1,5,7`), ranges (`1-5`), steps (`*/15`, `10-40/5`).
- Month names `JAN`–`DEC` and day names `SUN`–`SAT`, case-insensitive, in values and ranges.
- Both `0` and `7` mean Sunday.
- Field bounds: minute 0–59, hour 0–23, day-of-month 1–31, month 1–12, day-of-week 0–7.
- Descriptor aliases: `@yearly` / `@annually`, `@monthly`, `@weekly`, `@daily` / `@midnight`,
  `@hourly`.

Invalid input throws `CronParseError` carrying the offending field name, the offending token,
and the character offset in the original string. Wrong field count, out-of-range values,
reversed ranges (`5-1`), a step of `0`, and unknown names are all errors.

### 2. Occurrences

All date maths is **UTC only** — no timezone handling, no DST.

- `next(expr, from: Date, count = 1): Date[]` — the next `count` firing times strictly after
  `from`, ascending.
- `prev(expr, from: Date, count = 1): Date[]` — the previous `count` firing times strictly
  before `from`, descending.
- `matches(expr, date: Date): boolean`.
- Occurrences have zero seconds and zero milliseconds.
- **Day-of-month / day-of-week is an OR**, per crontab(5): when both fields are restricted
  (neither is `*`), a date matching *either* fires. When only one is restricted, only that one
  applies.
- Searching must terminate: an expression that can never fire (e.g. `0 0 30 2 *`, February 30)
  gives up after a bounded horizon of at most 5 years and returns fewer results rather than
  looping forever.

### 3. Description

`describe(expr: string): string` returns one lower-case English sentence, e.g.

- `*/15 * * * *` → `every 15 minutes`
- `0 9 * * MON-FRI` → `at 09:00, Monday through Friday`
- `30 4 1 * *` → `at 04:30, on day 1 of the month`
- `@daily` → `at 00:00, every day`

The exact wording is yours to choose, but it must be deterministic and covered by tests.

### 4. CLI

`src/cli.ts`, exposed via the `bin` field as `cronwise`:

- `cronwise next "<expr>" [--count N] [--from <ISO>] [--json]`
- `cronwise prev "<expr>" [--count N] [--from <ISO>] [--json]`
- `cronwise explain "<expr>"`
- `cronwise check "<expr>"` — exit code 0 when valid, 1 when not, with the parse error on stderr.
- `cronwise --help` and `cronwise --version`.

Human-readable output by default; `--json` prints machine-readable JSON. Unknown flags and
missing arguments produce a clear error on stderr and exit code 2. Argument parsing is
hand-written — no CLI framework.

## Non-functional

- Every behaviour above is covered by table-driven tests, including the error cases and the
  day-of-month/day-of-week OR rule.
- `README.md` documents the library API and every CLI command with runnable examples.
- Errors are typed; the library never throws a bare `Error` for user input.
