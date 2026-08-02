# arb-domain — what this desk is, and the two rules that outrank features

Every agent on this project shares this vocabulary and these constraints. When a task
description and this skill disagree, this skill wins; raise the conflict rather than
resolving it silently.

## The vocabulary

- **Venue** — a place a trade can happen: a centralized exchange (CEX) or an on-chain AMM
  pool (DEX). Everything reaches a venue through `VenueAdapter` or `ChainAdapter`.
- **Quote** — an observed price with the size available at it, **and the timestamp it was
  observed at**. A quote without an observation time is not a quote.
- **Route** — an ordered set of legs that starts and ends in the same asset. Two-venue,
  triangular within a venue, or cross-chain.
- **Gross spread** — the naive difference between the buy and sell price. It is a marketing
  number and means nothing on its own.
- **Net** — gross minus every cost: both venues' fees, gas, slippage at the actual size,
  transfer cost, and the safety margin. This is the only number that decides anything.
- **Opportunity** — a route whose **net** is positive at a size that is fundable and within
  policy. Nothing else earns the word.
- **Refusal** — a candidate that was evaluated and rejected, with a machine-readable reason.
  Refusals are output, not silence.
- **Plan** — an ordered list of legs with a deadline, per-leg slippage bounds, and an
  explicit statement of what exposure remains if a later leg fails.
- **Exposure** — an unbalanced position left open by a partial execution. The most dangerous
  state in the system.

## Rule 1 — testnet only, and it is not a configuration detail

There is no mainnet code path in this iteration. Mainnet chain ids and mainnet API hosts are
**rejected at config load** with a clear error, not warned about. If a build can be pointed
at mainnet by editing an environment variable, the requirement is not met.

This is not caution for its own sake: the same code that finds a spread also spends money,
and nothing in this iteration has been audited for that.

## Rule 2 — the honest answer is usually "no trade"

Most spreads do not survive their costs. That is the true state of the world and the
software must reflect it.

- Never tune a threshold, a fee assumption, or a safety margin so that more candidates pass.
  If you find yourself adjusting a constant to make a test go green, you are writing the
  bug this rule exists to prevent.
- Costs round **against the desk**: costs up, proceeds down. Always.
- A refusal carries its numbers. `net_negative` alone is useless; `net_negative` with the
  gross, each cost line, and the resulting net is what an operator can act on.
- Reasons are a closed set, not free text: `net_negative`, `below_min_size`,
  `depth_too_thin`, `stale_quote`, `risk_limit`, `plan_unfundable`. Adding a reason means
  adding it to the shared contract, not inventing a string.
- Predicted profit and realized profit are both recorded, and their difference is a
  first-class metric. A cost model that lies shows up there and nowhere else.

## Freshness and time

- Every decision records the age of the oldest quote it used. Older than the strategy's
  `max_quote_age_ms` ⇒ `stale_quote`, no exceptions.
- Time is **injected**, never read from a global clock in logic. A test that sleeps to wait
  for something is a broken test.
- Clock skew between venues is measured and stored, not assumed to be zero.

## Partial execution

A cross-venue plan is not atomic. Say so, in the plan, in the type system, and in the UI.

- After a fill, a failing later leg leaves exposure. Record the exposure, attempt the
  configured unwind, and **park the bot** if the unwind fails.
- A silent partial fill is the worst outcome this system can produce. Assert it cannot
  happen — that assertion is worth more than any feature.
- Every order carries a client id derived from the plan, so a retry after a timeout cannot
  place the same order twice.
