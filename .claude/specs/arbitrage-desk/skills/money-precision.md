# money-precision — how amounts are represented, everywhere

Money bugs are the only bugs in this project that are unrecoverable. The representation is
specified; it is not a matter of taste, and it does not vary by layer.

## The representation

- Every amount is an **integer in the asset's smallest unit** — wei, lamports, satoshi, or
  the exchange's tick.
- In Rust: `i128`. In TypeScript: `bigint`. On the wire and in JSON: a **decimal string**.
  In Postgres: `numeric(78,0)`.
- **No floats. No JavaScript `number` for an amount. At any boundary, ever.** Not for
  display, not "just for the chart", not in a test fixture. `JSON.parse` on an amount field
  must produce a string that is then parsed to `bigint`; if a number ever reaches the type,
  the parser is wrong.
- An amount carries its asset: `Amount { asset, raw, decimals }`. Adding two amounts of
  different assets must be a compile error, not a runtime check.
- Prices are fixed-point with an **explicit scale** that is part of the type. Mixing scales
  is a compile error.

## Rounding

- Round **against the desk**, always: costs up, proceeds down, fees up, received amounts
  down.
- Every rounding site has a test that asserts the direction, using a value that rounds
  differently under the two policies. A test that passes under both directions is not
  testing rounding.
- Never round in the middle of a chain of arithmetic to "keep numbers small". Round once,
  at the boundary where a real quantity is produced.

## Conversion at the edges

- Human input (`"12.5"`) → smallest units happens **once**, at the input boundary, with the
  asset's decimals, and rejects anything with more precision than the asset has.
- Smallest units → display happens **once**, at render. The formatter takes the decimals and
  a fixed display precision, and it never does arithmetic.
- Both directions are pure functions with unit tests covering: zero, one unit, the maximum
  representable, more decimals than allowed, negative, and the empty string.

## In the database

- `numeric(78,0)` for amounts. Never `float8`, never `money`.
- The TypeORM transformer that maps `numeric` ↔ `bigint` is written once and used
  everywhere; a test round-trips values at the extremes through a real Postgres.
- Aggregates (sums for P&L, totals for reports) are computed in SQL over `numeric`, and the
  result is read back as a string.

## In the UI

- Numbers are rendered in **tabular monospace**, right-aligned, with a fixed decimal count
  per column — see the design skill.
- A number that is still loading shows its skeleton at the width it will occupy, so nothing
  shifts when it arrives.
- Never format an amount with `toFixed` on a converted float. Format from the integer.
