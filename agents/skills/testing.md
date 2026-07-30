---
name: testing
description: Testing patterns for the BOS stack — Jest/Vitest unit tests, Playwright e2e, and growing a reusable test base. Use when writing/extending tests or when closing a dev cycle with testing. Primary skill for the qa role; all coding roles must leave the gate green.
---

# Testing patterns

The gate (`typecheck → lint → test → build`) is the arbiter of "done". Tests are the
part agents most often cheat, so the rules below are strict.

## Non-negotiables

- **Never weaken a test to make it pass.** No deleting assertions, `test.skip`,
  `expect(true)`, loosening a matcher, or `// @ts-ignore` to get green. If a test is
  genuinely wrong, fix the test *and say why in the run feedback* — don't silently
  gut it. Weakening the gate is a reportable finding, not a fix.
- **Test behavior, not implementation.** Assert on observable output/state, not
  internal call counts (unless the interaction *is* the contract, e.g. "enqueues a
  job").
- **Deterministic:** no real network, no real clock, no `Math.random` in
  assertions. Fake timers, seed data, mock external IO (the `claude` CLI driver, HTTP).
- **One reason to fail per test.** Arrange–Act–Assert; clear names describing the
  behavior (`marks task failed after MAX_ATTEMPTS`).

## Layers

- **Unit (Jest backend / Vitest frontend):** services, the engine (planner DAG,
  retry/budget policy, gate result parsing), pure functions. Mock the repo/queue/CLI.
- **Integration:** a queue worker against a real Redis+Postgres (test containers);
  the driver against a **fake `claude` binary** that emits canned stream-json (so we
  test parsing/telemetry/error-classification without spending tokens).
- **e2e (Playwright):** the happy path through the UI — submit a spec → task appears
  on the board → reaches done/failed with feedback + cost shown. Data-testid hooks,
  no brittle text selectors. Auto-wait, no fixed sleeps.

## Grow the reusable test base

- Every bug fixed gets a **regression test** that fails before the fix and passes
  after. Every new gate failure mode the orchestrator hits becomes a driver test
  fixture. The test base is an asset that compounds — extend it, don't duplicate it.
- Shared fixtures/builders for entities (`makeTask()`, `fakeClaudeRun({...})`) live
  in one place and are reused.

## Fake claude driver fixture (key for this project)

Simulate provider behavior deterministically: success (with a `total_cost_usd` +
`usage` result event), a 429/overload (retryable), a non-zero exit (fatal), and a
truncated stream. The engine's error-classification and telemetry are tested against
these — never against the live subscription.

## How to run

```bash
# backend
npm run typecheck && npm run lint && npm test
# frontend
npm run typecheck && npm run lint && npm run test && npm run build
# e2e (needs the app running)
npx playwright test
```
