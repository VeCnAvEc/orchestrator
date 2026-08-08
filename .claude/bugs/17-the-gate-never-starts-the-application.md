# 17. Every gate stage green, and the application has never once been started

**Status:** open — a missing gate stage, not a defect in any one project
**Found:** 2026-08-09, trying to open the Arbitrage Desk and look at it after 60 of 62 tasks
had merged on a green gate.
**Cost:** unknown and probably large. 60 tasks, ~$570 and four nights produced an API that
exits on `node dist/main.js`. Nothing in the pipeline could have said so.

## What was observed

The delivered monorepo passes its own gate — `committed → typecheck → lint → test → build`,
every stage, on every merged task. Starting the API fails, and not once: **four independent
boot blockers, each fatal on its own**, found by fixing one and hitting the next.

**1. Production code imports `vitest`.** `packages/adapters/src/index.ts` re-exports its two
conformance *suites*, which `import { describe, expect, it } from 'vitest'` at module scope.
Every production module that imports `@arb/adapters` — `execution/venue-adapter-resolver.ts`,
`wallets/deposit-addresses.service.ts` — therefore imports vitest, which throws
"Vitest failed to access its internal state" anywhere outside a vitest run. Under `vitest run`
the import is perfectly legal, which is why the test stage is green.

**2. The dev runner cannot run this app at all.** `start:dev` is
`node --import tsx/esm --watch src/main.ts`, and tsx is esbuild-based: it does not implement
`emitDecoratorMetadata`. Every NestJS constructor injection resolves to `undefined`
(`Cannot read properties of undefined (reading 'engine')`). The script has therefore never
worked and cannot.

**3. The workspace packages point at TypeScript.** Both declare `"main": "./src/index.ts"`,
so the built API resolves `@arb/contracts` to a `.ts` file and Node refuses it
(`ERR_UNKNOWN_FILE_EXTENSION`). Fine under a TS-aware test runner; impossible in production.

**4. Circular entity imports break under ESM.** 18 of the TypeORM entities reference each
other, and `emitDecoratorMetadata` emits `__metadata("design:type", LedgerAccount)` eagerly at
class-definition time — a temporal dead zone under ESM
(`Cannot access 'LedgerAccount' before initialization`). The canonical fix is TypeORM's
`Relation<T>` wrapper, which exists precisely for this.

And behind those, a fifth: with all four patched in a scratch clone, Nest gets as far as
resolving the DI graph and fails on `SettingsModule` requiring `UserRepository` from a module
it does not import. Unit tests construct those services directly, so no test ever built the
graph.

## The cause

The gate proves that the code **compiles**, **lints** and **passes its tests**. It never
proves the artifact **runs**. Those are different claims, and the whole class of defects above
lives in the gap:

- a `.ts` entry point is fine for a test runner and fatal for `node`;
- a test-only import is fine under vitest and fatal outside it;
- decorator metadata is emitted by `tsc` and dropped by `tsx`;
- an ESM module cycle is invisible until something actually evaluates the modules in order;
- a Nest DI graph is only ever assembled at boot.

Every one of them is invisible to `typecheck / lint / test / build` by construction. The
project's own constitution says "`committed → typecheck → lint → test → build` — whichever of
these the repo defines", and the planner dutifully created a task for each. Nobody wrote the
one that says *and then it starts*, because the gate has no such stage to fill.

## The fix

Add a **smoke stage** to the gate, after `build`: run the thing and see whether it is alive.
For a repo that declares a start script, that is roughly

1. `npm start` (or the declared entry) with a short timeout,
2. poll a health endpoint — or simply require the process to still be running after N seconds
   and to have exited 0 if it is a CLI,
3. kill it, and fail the stage on a non-zero exit or a dead process.

Like every other stage it must be **skipped when the repo does not define it** — a library
has nothing to start, and the stage should cost nothing there. The natural contract, matching
how the gate already discovers `typecheck`/`lint`/`test`/`build`, is an npm script named
`smoke` (falling back to `start` plus a `healthcheck` URL from the manifest); a repo that
defines one is held to it from then on, and the first task that adds a server is the task that
adds it.

Worth noting what this would have caught beyond booting: the Cronwise run produced a CLI whose
`dist/cli.js` I ran by hand to check it worked. That check should not have been mine to make.
