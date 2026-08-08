# Project stack — read this before your role's default stack

This project is **not** a web application. Ignore any default stack your role prompt names
(NestJS, TypeORM, Postgres, Redis, React, Vite, Tailwind). None of them appear here.

**What this project is:** one dependency-free TypeScript package — a library plus a CLI —
sitting at the repository root.

## Directory contract

There is no `backend/` directory and no `frontend/` directory. Where your role prompt says
"stay inside `backend/**`" or "stay inside `frontend/**`", read it as **`src/**` plus the
root config files** for this project.

```
package.json          root, single package, "type": "module"
tsconfig.json         strict; tsconfig.build.json for the build stage
eslint.config.js      flat config
src/                  library sources
src/index.ts          the public API — everything exported goes through here
src/cli.ts            the CLI entry point
src/**/*.test.ts      vitest tests, next to the code they cover
README.md
```

QA writes tests as `src/**/*.test.ts` — not under `backend/` or `frontend/`.

## Rules that bind every role

- **Zero runtime dependencies.** If you think you need one, you have misread the task: write
  the twenty lines instead. Dev dependencies are limited to `typescript`, `vitest`, `eslint`,
  `@eslint/js`, `typescript-eslint` and `@types/node`.
- **UTC only.** No timezone library, no local-time arithmetic, no `Date` methods without the
  `UTC` in the name (`getUTCHours`, not `getHours`).
- **No network, no filesystem writes outside the repo, no child processes** in library or CLI
  code. The package computes and prints; that is all.
- Keep the four gate scripts (`typecheck`, `lint`, `test`, `build`) working at all times. If
  your task is the one that creates them, create all four in the same commit.
- Errors for bad user input are typed classes exported from the package, never a bare `Error`.

## Nothing here needs a human

There are no API keys, tokens, accounts, domains, vendor portals or approvals in this project.
If a task looks like it needs one, you have misread it — re-read the spec and do the work.
Do not raise a `needs-human` escalation for this project.
