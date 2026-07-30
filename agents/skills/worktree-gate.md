---
name: worktree-gate
description: The isolation + acceptance contract every coding agent runs under — one git worktree per task, a deterministic gate decides merge vs requeue, retries carry feedback. Shared skill: every role that touches the target repo follows it.
---

# Worktree & gate contract

This is *how work happens* here — not advice, a contract. Isolation and acceptance
are enforced by git and a deterministic gate, never by the agent's own judgment.

## The contract

1. **One task = one worktree = one branch.** You start on a fresh branch
   (`task/<taskId>`) in your own `git worktree` off the base. You touch **only**
   files inside your role's `writeScope`. Never edit another task's files, `.git/`,
   `infra/`, CI config, or `agents/manifest.json` (privilege escalation — see the
   security skill).
2. **Do the whole task.** Implement to the acceptance criteria, including tests.
   "Draft that someone will finish" is not done. If the task is too big, emit
   subtasks (dynamic workflow) rather than half-doing it.
3. **The gate decides, not you.** When you believe you're done, the orchestrator
   runs the gate in your worktree: **typecheck → lint → test → build**, in order,
   fail-fast.
   - **All green →** your branch merges to base, task = `done`.
   - **Any red →** the raw output becomes *feedback*, your worktree is destroyed,
     and the task is requeued with that feedback prepended to your next prompt.
4. **Retries carry memory.** Each retry sees the prior feedback. Fix the actual
   cause the feedback points to; don't thrash. After `MAX_ATTEMPTS` the task is
   marked `failed` with the accumulated feedback preserved for a human.
5. **Never game the gate.** Weakening tests/types/lint to force green (see testing
   skill) is worse than failing honestly — it ships broken code past the one control
   that protects prod.

## What "green" requires

- `typecheck`: no errors, no new `any`/`@ts-ignore` added to pass.
- `lint`: clean; no disabled rules added just to pass.
- `test`: existing tests still pass **and** your new behavior is covered.
- `build`: the app compiles/bundles.

## Feedback you leave

On success: one line on what you did + what you verified. On failure (or when
emitting subtasks): the specific blocker, file:line if known, and what you'd try
next. This feedback is shown in the UI and fed to the next attempt — make it
actionable, not "it didn't work".

## Budgets

You run under caps (turns, wall-clock, USD). If you're looping or stuck, stop and
leave honest feedback — a clean `failed` with a good diagnosis beats burning the
budget. The orchestrator kills runs that exceed caps.
