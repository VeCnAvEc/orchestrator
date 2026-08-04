# 07. `test` went from never failing the gate to joint-largest cause

**Status:** open — hypothesis only, no fix attempted
**Found:** 2026-08-04, comparing gate statistics before and after the self-gating change
**Cost:** not separable yet, but gate rejections cost a whole run each (~$5)

## What was observed

Gate rejections by stage, same project, before and after agents were told to run the gate
themselves before committing:

| stage | night 1 (43 gated runs) | night 2 (40 gated runs) |
|---|---|---|
| `typecheck` | 10 | 12 |
| `test` | **0** | **12** |
| `committed` | 2 | 3 |
| `lint` | 3 | 3 |
| `format (rustfmt)` | 2 | 2 |

Overall pass rate barely moved: 58% → 62%.

Note also a correction to an earlier claim: an interim measurement reported 85% on a 7-run
sample. It did not hold over 40 runs. Small samples were reported too confidently.

## The cause — hypothesis, not established

Two candidates, and they are separable by evidence not yet gathered:

1. **Agents skip the slowest stage.** The self-gating instruction lists all stages, but
   `test` is by far the most expensive to run. An agent under turn pressure that runs
   `typecheck` and `lint` and then commits would produce exactly this shift — typecheck
   rejections down per run, test rejections up.
2. **The remaining work simply has more tests.** Night two was frontend screens with
   component tests and both e2e suites; night one was Rust crates and adapters. More test
   surface, more ways to be red.

These predict different things. Under (1) the transcripts of test-rejected runs would show no
`npm test` before the commit; under (2) they would show it passing locally and failing in the
gate — which would point at environment differences, not discipline.

## What would have to happen before fixing

Read the transcripts of the twelve `test`-rejected runs and count how many ran the test suite
themselves. That is a query over the stored `assistant` events, not a guess. Only then is it
clear whether the fix is a prompt change (make `test` non-optional and say why), a budget
change (tests need turns), or nothing at all.

Deliberately not fixed: changing the skill again on a hypothesis would make the next
measurement uninterpretable.
