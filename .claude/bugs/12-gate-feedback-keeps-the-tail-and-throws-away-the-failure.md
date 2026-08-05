# 12. The gate hands the agent the passing tail of the output and throws the failure away

**Status:** fixed — output is kept as head + failure lines + tail instead of a rolling tail
**Found:** 2026-08-05, reading why `Settings: masked keys, risk defaults, webhooks, kill switch`
failed at 6/6
**Cost:** at minimum this task — $12.96 over six attempts, plus `Design pass 2` blocked behind
it. Very likely a large share of every `test`-stage rejection on this project, which is 12+
runs. This is almost certainly the mechanism behind [07](07-test-stage-now-dominates-rejections.md).

## What was observed

The task failed with `gate failed; retries exhausted (6/6)`. Its final attempt was a real,
serious attempt — 140 turns, $7.84, red at `test`. So I read the gate output it had been
given, expecting a test failure:

```
Test Files  53 passed (53)
     Tests  282 passed (282)
Test Files  12 passed (12)
     Tests  200 passed (200)
Test Files   3 passed (3)
     Tests   73 passed (73)
```

Every suite in the recorded output passed. The stage's own verdict was `test FAIL exit=1`,
duration 83.7s. There is no failure anywhere in the text — the last thing in it is a package
reporting 73/73 green.

That is what the agent was handed as feedback: *"Gate failed at test (exit 1)"*, followed by
a wall of checkmarks. Six attempts, and the last one was being asked to fix something it
could not see.

## The cause

Two separate truncations, both keeping the **tail**:

```ts
if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT * 2);   // while streaming
output: out.trim().slice(-MAX_OUTPUT),                               // on completion
```

Keeping the tail is the natural choice, and for a single test process it is right — the
failure summary is the last thing printed. It is exactly wrong for a monorepo.

The project's root script is:

```
npm run test --workspaces --if-present
```

`npm run --workspaces` does **not** stop at the first failing package. It runs every
workspace, prints its `npm error` block where the failure happened, and exits non-zero at the
end. Confirmed directly: with a deliberately broken checkout, all four workspaces ran and
each reported its own error, in order.

So the shape of a monorepo test failure is: failure near the top, then thousands of
characters of *other packages passing*. The rolling buffer discards the failure while the
process is still running — before the exit code that would have told anyone it mattered even
exists. By the time the stage is judged, the evidence is gone.

The reason this is worth more than a truncation tweak: the gate's whole contract with the
agent is "here is why I rejected your work." A gate that rejects work and then reports only
the parts that succeeded is not a slow feedback loop, it is a broken one. It also explains
the otherwise strange pattern in 07 — `test` going from never failing to dominant — because
`test` is the only stage whose output is dominated by *successes*. `typecheck` and `lint`
print almost nothing when they pass, so their failures never get buried.

## The fix

`StageOutput` keeps three bounded regions instead of a rolling tail:

- **head** (1500 chars) — where a monorepo failure usually is;
- **failure lines** (2500 chars) — any line matching a broad failure pattern, captured as it
  streams, so a failure in the *middle* survives too;
- **tail** (2500 chars) — what a single-process failure needs, and what says which packages
  actually ran.

Assembled only when the stage failed, with each region labelled so the agent is not left
guessing whether it is reading a contiguous log. A passing stage still gets its plain tail —
nobody reads it.

Capturing failure lines while streaming is the part that matters. Head-plus-tail alone would
still lose a failure in workspace 3 of 5, which is the same bug with a smaller window.

The pattern is deliberately broad (`FAIL`, `✕/×/✗`, `npm error`, `error TS…`, `error[E…]`,
`AssertionError`, `panicked at`, `Expected`/`Received`, …). A missed failure line costs an
attempt; an extra kept line costs a few tokens.

## Fixes considered and not taken

1. **Just raise `MAX_OUTPUT`.** Does not fix it — this run produced far more than 8000 chars
   of passing output after the failure, and a bigger buffer only moves the threshold.
2. **Make the gate run each workspace itself** and report the failing one. Better feedback in
   principle, but it makes the gate own the repo's build topology, which it deliberately does
   not — it runs the repo's own scripts.
3. **Add `--bail` / stop at the first failing workspace.** Rewrites the project's scripts to
   suit the gate. Same objection, and it would hide genuinely independent failures.

## What this does not explain

Why the underlying tests were failing at all is still unknown — the evidence was destroyed
before I could read it. That is the honest state: this fixes the blindness, not the tests.
The next `test` rejection will, for the first time, say what actually broke. 07 stays open
until one of them does.
