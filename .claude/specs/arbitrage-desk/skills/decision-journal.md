# decision-journal — logging as a feature

The operator's question is always the same: **"why did you — or why didn't you — trade?"**
The system must answer it without anyone reading code or grepping a log file. That answer is
a product surface, so it is designed and tested like one.

## The journal

Every candidate the engine evaluates is persisted, whether or not it traded:

- the snapshot it was found in (venue quotes with their observation timestamps, gas price,
  pool state — enough to reproduce the decision offline);
- the gross spread;
- **every cost as its own line**: each venue's fee, gas, slippage at the chosen size,
  transfer cost, safety margin;
- the net;
- the verdict, and for a refusal the machine-readable reason from the closed set in the
  arb-domain skill;
- the binding constraint on size, by name ("capped by depth", "capped by balance");
- the correlation id.

A journal entry must let a reviewer **recompute the net by hand** and get the same number.
If it does not, the entry is incomplete. There is a test for exactly this: take a fixture,
run the engine, and assert the entry's cost lines sum to the reported net.

## Correlation

One id is generated at the start of a scan and threaded through detection, sizing, risk,
planning, execution, settlement, and every log line and journal row along the way. Given an
id, the entire life of a decision is one query. Given a trade, its scan is one hop away.

## Logs

- **Structured JSON**, one object per line, with `ts`, `level`, `correlation_id`, `event`,
  and typed fields. Never a formatted sentence with values interpolated into it — the string
  is for humans, the fields are for queries, and only the fields are contractual.
- Levels used properly: `error` is something a human must act on; `warn` is degraded but
  handled; `info` is a state change worth reconstructing later; `debug` is off in production.
  A log line that fires on every scan at `info` is noise that will hide the one that matters.
- **Secrets never reach a log.** Redaction is a shape-based pass over every logged object —
  it catches key formats the code never explicitly stored. Test it with a payload containing
  an API secret, a private key, and a signed URL.
- Errors log the cause chain, not just the top message, and never the whole request body.

## Metrics

Track and expose: scan latency; quote age at decision time; opportunities evaluated per
hour; hit rate; **realized versus predicted profit**; and total cost paid in gas and fees.

Realized-versus-predicted is the one that matters. It is the only place a wrong cost model
shows up, and a desk whose predictions drift from its fills is broken regardless of what the
P&L says that day.

## Execution timelines

For every plan that executed, record per leg: submitted at, filled or failed at, quoted
price, fill price, realized slippage, and the venue's own order id. When a later leg fails,
record the exposure that was left, the unwind that was attempted, and its outcome. This is
the record that tells an operator whether a loss was the market or a bug.
