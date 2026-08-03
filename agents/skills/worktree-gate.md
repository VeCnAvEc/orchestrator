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
3. **Run the gate yourself before you finish. Every time.**
   This is the single most expensive habit to get wrong. Measured on a real run: 18 of 43
   completed runs were rejected by the gate, **10 of them on `typecheck` alone**, and each
   rejection threw away the entire run and bought a fresh one — roughly $48 of $117 spent
   on work that was re-done. Fixing a type error costs you a few turns inside a context you
   already have loaded; being rejected costs a whole new attempt.

   So, before you declare yourself done, run **the same commands the gate will run, in the
   same order**, and keep going until they are all green:
   - whichever of `typecheck`, `lint`, `test`, `build` the repo defines as npm scripts;
   - and if the repo has a `Cargo.toml`: `cargo check --workspace --all-targets`,
     `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
     `cargo test --workspace`, `cargo build --workspace`.

   **Commit only after they pass.** If you cannot get them green, say exactly which stage is
   red and why in your feedback — do not hand a red tree to the gate and hope.

4. **The gate decides, not you.** When you believe you're done, the orchestrator
   runs the gate in your worktree: **typecheck → lint → test → build**, in order,
   fail-fast. It is a re-check, not your first check.
   - **All green →** your branch merges to base, task = `done`.
   - **Any red →** the raw output becomes *feedback*, your worktree is destroyed,
     and the task is requeued with that feedback prepended to your next prompt.
5. **Retries carry memory.** Each retry sees the prior feedback. Fix the actual
   cause the feedback points to; don't thrash. After `MAX_ATTEMPTS` the task is
   marked `failed` with the accumulated feedback preserved for a human.
6. **Never game the gate.** Weakening tests/types/lint to force green (see testing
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
