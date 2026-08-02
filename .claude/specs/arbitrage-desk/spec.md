# Cross-Venue Arbitrage Desk — Project Spec

## 1. What this is

A self-hosted arbitrage desk: it watches prices for the same asset across centralized
exchanges and on-chain AMMs, finds moments where buying on one venue and selling on
another clears **more than every cost of doing it**, and executes that trade under a risk
policy the operator sets. Around the engine sits a subscription product — plans unlock
strategies — an operator console, and a full admin panel.

Build it end to end: the engine, the venue adapters, the control plane, the billing, the
web app, the admin panel, and the tests. Everything must typecheck, lint, test and build
green.

### 1.1 Two rules that outrank every feature below

**Testnet only. There is no mainnet code path in this iteration.** Every chain adapter
talks to a testnet/devnet, every exchange adapter talks to that exchange's testnet/demo
environment. Mainnet chain ids and mainnet API hosts are rejected at config load with a
clear error — not warned about, rejected. A build that can be pointed at mainnet by
changing an environment variable has failed this requirement.

**Profitability is computed net of everything, and the honest answer is usually "no".**
An opportunity is only an opportunity after subtracting: both venues' taker fees, gas at
the current base fee plus priority fee, AMM slippage at the actual trade size, bridge or
transfer cost and time where the legs are on different venues, and a configurable safety
margin. Most spreads do not survive that, and the system must say so out loud — see the
decision journal in §10. Do not tune the numbers so that more trades pass. A desk that
reports a profit it did not make is worse than one that trades nothing.

Because of that, "can it earn on a $100 balance" is a question the software must *answer*
with its own numbers, not a target to hit. Small balances make gas a larger fraction of
every trade, so the engine must handle "the minimum viable size for this opportunity is
above your balance" as a normal, logged outcome.

## 2. Stack (fixed — do not substitute)

- **Repo:** one polyglot monorepo. npm workspaces AND a Cargo workspace, both rooted at
  the repo root. Node 22 LTS, Rust stable (edition 2021).
- **Engine:** Rust. A library crate plus a thin binary. Deterministic, no I/O.
- **Control plane / API:** Node.js + TypeScript, Fastify, TypeORM.
- **Database:** PostgreSQL 16, migrations only, never `synchronize: true`.
- **Cache / queues / pub-sub:** Redis 7 + BullMQ.
- **Frontend:** React + Vite + TypeScript + Tailwind CSS. React Router.
- **Tests:** Rust `#[test]` / `#[cfg(test)]`; Vitest for TypeScript; `jsdom` +
  `@testing-library/react` for components; Playwright for two end-to-end specs.
- **Lint:** ESLint flat config for TS; `cargo clippy -D warnings` and `cargo fmt` for Rust.

### 2.1 The division of labour, and why

**Rust owns everything deterministic. Node owns everything that touches the network.**

The engine takes a snapshot of the world as JSON — order books, pool reserves, fee
schedules, gas prices, balances, risk limits — and returns decisions as JSON. It opens no
sockets, reads no clock it was not given, and holds no keys. That makes it exhaustively
testable from fixtures, fast, and impossible to make non-deterministic by accident.

Node does the messy part: RPC calls, exchange REST and websockets, retries, rate limits,
key custody, persistence, billing, serving the UI.

This is not negotiable, and it has a practical consequence: **do not add chain or exchange
SDKs to the Rust workspace.** No `solana-sdk`, no `web3`/`alloy`, no `reqwest` in the
engine crates. Their dependency trees take longer to compile than the whole gate budget,
and none of that code belongs on the deterministic side anyway. Chain I/O uses
`viem` (EVM) and `@solana/web3.js` (Solana) on the Node side.

## 3. Repo layout and the gate

```
Cargo.toml                  [workspace] members = ["crates/*"]
package.json                npm workspaces: apps/*, packages/*
crates/
  arb-core/                 domain types, fixed-point money, errors
  arb-math/                 AMM math, order-book walking, fee/gas models
  arb-engine/               opportunity detection, sizing, risk, execution planning
  arb-cli/                  the binary: JSON in → JSON out
apps/
  api/                      Fastify control plane, TypeORM, BullMQ workers
  web/                      React operator console + admin panel
packages/
  contracts/                shared TS types + zod schemas (the engine's JSON contract)
  adapters/                 venue + chain adapters (CEX REST/WS, EVM RPC, Solana RPC)
docs/
```

The repo root defines `typecheck`, `lint`, `test` and `build`, each delegating to every
workspace that defines it. Those four, plus the Rust stages the gate runs on its own
(`cargo check`, `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`,
`cargo build`), are the gate. **Both halves must be green.**

Keep the Rust dependency list small and pure-Rust. `serde`, `serde_json`, `thiserror`,
`rust_decimal` (or hand-rolled fixed point), `proptest` for property tests. Nothing that
compiles C.

## 4. Money, and the types that carry it

Money bugs are the ones that matter here, so the representation is specified, not left to
taste.

- Every amount is an **integer in the asset's smallest unit** (wei, lamports, satoshi,
  or the exchange's tick), carried as `i128` in Rust and as a **decimal string** in JSON
  and Postgres (`numeric(78,0)`). Never a float, never a JS `number`, at any boundary.
- Prices are exact rationals or fixed-point with an explicit scale; the scale is part of
  the type, and mixing scales is a compile error, not a runtime surprise.
- Rounding is always **against the desk**: round costs up, round proceeds down. A rounding
  test must assert this direction explicitly.
- Every quantity carries its asset and its venue. `Amount { asset, raw, decimals }` —
  adding two amounts of different assets must not compile.

## 5. The Rust engine

### 5.1 `arb-math`

- **Constant-product AMM (Uniswap V2 / PancakeSwap V2):** exact output for a given input
  including the fee, the inverse (input required for a desired output), price impact, and
  the optimal trade size across a pair of pools. All integer math, no floats.
- **Concentrated liquidity (Uniswap V3):** quoting across ticks — walk the initialized
  ticks, consume liquidity range by range, stop when the input is exhausted. Given tick
  data as input; discovering it is Node's job.
- **Order book walking:** given depth, compute the average fill price for a size, the size
  available above a price limit, and the slippage that size will suffer.
- **Cost model:** taker/maker fees per venue, gas as `base_fee + priority_fee` times the
  operation's gas estimate, transfer/bridge cost and expected latency, and a safety margin
  in basis points.
- Property tests: quoting then inverse-quoting returns the original size within one unit;
  price impact is monotonic in size; walking a book never fills more than its depth.

### 5.2 `arb-engine`

- **Detection.** Given a market snapshot, enumerate candidate routes and return those
  whose **net** result is positive: simple two-venue (buy A, sell B), triangular within
  one venue (A→B→C→A), and cross-chain (buy on chain X, sell on chain Y, with the transfer
  cost and time priced in).
- **Sizing.** The size that maximizes net profit, clamped by: available balance, the
  strategy's max position, the venue's min/max order size, and the depth that keeps
  slippage under the policy limit. Report the binding constraint by name — "capped by
  depth", "capped by balance" — because that is what the operator needs to know.
- **Risk.** Take-profit and stop-loss levels, max slippage, per-strategy and per-day loss
  limits, max concurrent positions, cooldown after a loss, and a kill switch that stops
  everything at once. Risk is checked in the engine, deterministically, before an
  execution plan is emitted.
- **Execution plan.** An ordered list of legs with a deadline, a max-slippage bound per
  leg, and an explicit rollback intent for each: what happens if leg two fails after leg
  one filled. The plan states whether it is atomic; a cross-venue plan is not, and must
  carry the exposure that leaves open.
- **The refusal is a first-class output.** Every candidate that was rejected comes back
  with a machine-readable reason (`net_negative`, `below_min_size`, `depth_too_thin`,
  `stale_quote`, `risk_limit`, `plan_unfundable`) and the numbers behind it. This is what
  makes the desk honest and the journal in §10 useful.

### 5.3 `arb-cli`

One binary, newline-delimited JSON on stdin and stdout, one request per line. Commands:
`quote`, `detect`, `size`, `plan`, `risk-check`. The JSON contract is shared with the
Node side via `packages/contracts` (zod schemas), and a test asserts the schemas and the
Rust structs agree on a set of golden fixtures — a contract that drifts silently is the
failure mode this design would otherwise invite.

## 6. Venues and chains

All of it sits behind two ports, and every test uses a fake:

```
ChainAdapter    getBlock, getGasPrice, getBalance, readPool, sendTransaction, waitForReceipt
VenueAdapter    getSymbols, getOrderBook, getFees, getBalances, placeOrder, cancelOrder, getOrder
```

**Chains (testnets only).** Ethereum Sepolia, BSC Testnet, Solana Devnet, Polkadot Westend.
EVM chains share one adapter parameterized by chain id. Solana gets its own. Polkadot gets
an adapter that implements the same port against fixtures; live Westend calls are not
required in this iteration, but nothing outside the adapter may know that.

**DEXes.** Uniswap V2 and V3 (Sepolia), PancakeSwap V2 (BSC Testnet), one constant-product
AMM on Solana Devnet. Quoting goes through `arb-math`; the adapter only fetches state.

**CEXes.** Binance Spot Testnet and OKX Demo Trading. Both behind `VenueAdapter`, both
driven by recorded fixtures in tests. Two more venues (Bybit demo, KuCoin sandbox) must be
addable by writing one adapter and no other change — prove it with a test that runs the
adapter conformance suite over every registered adapter.

**Freshness.** Every quote carries the timestamp it was observed at. A quote older than
the strategy's `max_quote_age_ms` cannot be traded on; the engine rejects it as
`stale_quote`. Clock skew between venues is measured and recorded, not assumed to be zero.

## 7. Strategies, plans, and subscriptions

Strategies are the product. A plan unlocks strategies, and the entitlement check happens
in the API, not in the UI.

| Plan | Price | Strategies | Limits |
|---|---|---|---|
| Free | $0 | Paper trading only, one venue pair | 1 bot, 5-minute scan interval, no live execution |
| Starter | $19/mo | Two-venue CEX↔CEX, same-chain DEX↔DEX | 3 bots, 30s scans, $1k notional cap |
| Pro | $79/mo | + triangular, + CEX↔DEX | 10 bots, 5s scans, $25k notional cap, custom pairs |
| Desk | $249/mo | + cross-chain, + custom strategy parameters | 50 bots, 1s scans, no notional cap, API access |

- A subscription has a status machine: `trialing → active → past_due → canceled`, with
  `paused` reachable from `active`. Plan changes mid-period are prorated by seconds
  remaining; the proration arithmetic is integer and has its own test.
- Every entitlement is one function, `can(user, capability, context)`, used by the API and
  reflected in the UI. A capability the plan does not include is a `402` with the plan
  that would grant it — never a silent no-op.
- Downgrading below what is running does not kill running bots mid-trade: they finish the
  open position, then park with a clear reason.
- Usage is metered: scans, opportunities evaluated, orders placed, notional traded. Metering
  is idempotent per event id, because a retried worker must not double-count.

## 8. Funds

The user funds the desk to let it trade. On testnet, with tokens that cost nothing — the
mechanics are real, the money is not.

- Each user gets a **per-chain deposit address** and a per-venue sub-account. Balances are
  tracked in a ledger with **double-entry semantics**: every movement is two postings that
  sum to zero, and a test asserts the invariant holds across a randomized sequence of
  deposits, trades, fees and withdrawals.
- **Allocation:** the user assigns a portion of a balance to a bot. A bot may only spend
  its allocation. Unallocated funds are untouchable by any strategy.
- **Withdrawal is always available** for anything not locked in an open position, and the
  request path is auditable end to end.
- Keys for testnet wallets are encrypted at rest (AES-256-GCM) with a master key from the
  environment. If the key is absent the wallet features are **disabled**, never downgraded
  to plaintext. No endpoint ever returns a private key or a full API secret — only masks.

## 9. Bots and the trading loop

A bot is a strategy plus a configuration plus an allocation. Its loop:

`scan → detect → size → risk-check → plan → execute → settle → journal`

- **Configurable per bot:** pairs (or "follow the strategy's own pair selection"), venues,
  scan interval, max position, take-profit, stop-loss, max slippage, daily loss limit,
  quote staleness bound, and whether execution is live or paper.
- **Paper mode is not a stub.** It runs the identical path and fills against the observed
  book with the same slippage model, so paper results and live results are comparable.
  Every plan records which mode produced it.
- **Failure is expected, not exceptional.** A leg that fails after another filled leaves
  exposure; the bot must record the open exposure, attempt the configured unwind, and
  park itself if the unwind fails. A silent partial fill is the worst outcome in this whole
  system — assert it cannot happen.
- **Idempotency:** every order carries a client-generated id derived from the plan, so a
  retry after a timeout cannot place the same order twice. Test the timeout-then-retry path
  explicitly.

## 10. Observability — the decision journal

Logging here is a feature, not plumbing. The operator's question is always *"why did you
(not) trade?"*, and the system must answer it without anyone reading code.

- **Structured JSON logs** with a correlation id threaded from scan through settlement.
  Levels used properly; secrets never logged; a shape-based redaction pass catches API
  keys and private keys even if something tries to log them.
- **The decision journal** is a persisted, queryable record of every opportunity: the
  snapshot it was found in, the gross spread, every cost subtracted with its own line, the
  net, the verdict, and — when refused — the machine-readable reason. It is the UI's main
  screen, and it is what makes "why not?" answerable.
- **Trade timeline:** for an executed plan, every leg with submitted/filled/failed
  timestamps, the fill price versus the quoted price, and the realized slippage.
- **Metrics:** scan latency, quote age at decision time, opportunities per hour, hit rate,
  realized versus predicted profit, and total cost paid in gas and fees. Realized-vs-
  predicted is the number that tells the operator whether the cost model is lying.

## 11. Web app — the operator console

- **Dashboard.** Live P&L (realized and unrealized), open positions, active bots, today's
  costs, and the opportunity feed streaming in over a websocket.
- **Opportunity feed.** Every candidate as it is evaluated: route, venues, gross spread,
  net after costs, verdict. Refusals are shown by default, dimmed, with the reason — the
  operator learns more from those than from the fills.
- **Opportunity detail.** The full cost breakdown as a waterfall from gross spread down to
  net, the depth that constrained the size, and the plan that was (or was not) produced.
- **Bots.** List, create, edit, start/stop. The editor covers every field in §9, validates
  against the plan's entitlements, and shows a backtest-style preview: "over the last 24h
  of recorded snapshots this configuration would have found N opportunities, M profitable".
- **Positions and trades.** Open positions with live mark and distance to TP/SL; trade
  history with the timeline from §10.
- **Funds.** Balances per chain and venue, deposit addresses with QR, allocations per bot,
  withdrawal requests.
- **Billing.** Current plan, usage against limits, upgrade/downgrade with the proration
  shown before confirming, invoice history.
- **Settings.** API keys (write-only, masked), risk defaults, notification webhooks, and
  the global kill switch — reachable in one click from anywhere.

## 12. Admin panel

A separate, role-gated area (`admin` role required, enforced server-side):

- **Users:** search, detail, plan and subscription state, impersonate for support (audited,
  time-boxed, and impossible to use for placing orders).
- **Subscriptions and revenue:** MRR, churn, plan distribution, failed payments and the
  dunning queue.
- **Venues and chains:** adapter health, RPC latency and error rates, rate-limit headroom,
  and a per-venue enable/disable switch that takes effect without a deploy.
- **System:** worker queue depth, failed jobs with their payloads and a retry button,
  scheduler state, and a feature-flag panel.
- **Audit log:** every admin action, who, when, what changed, before and after.

## 13. Design

The audience is someone watching money move. The interface is a professional instrument:
**dense, quiet, and precise**. It is not a landing page and must never look like one.

**Foundations**

- **Dark-first**, with a light theme that is a real theme and not an inversion. Both ship,
  both are checked for contrast, and the toggle is remembered.
- **Colour is information, never decoration.** A neutral slate ramp carries the whole
  interface; saturated colour is reserved for meaning: profit, loss, pending, refused,
  killed. Do not colour a heading. Green and red are load-bearing here, so they must also
  be distinguishable without hue — pair them with sign, arrow, or position.
- **Numbers are tabular monospace**, right-aligned, with a fixed decimal count per column
  so digits line up down the column and a change of magnitude is visible as a change of
  width. Never let a number reflow the layout as it updates.
- **Type scale:** one family for prose, one mono family for numbers and identifiers. Four
  sizes, no more. 12px is the floor for anything an operator must read under stress.
- **Density:** a table row is 28–32px. A dashboard shows a hundred rows without scrolling
  on a 1440px screen. Padding is a budget, not a decoration.
- **Spacing** is a 4px scale; nothing is off-grid.

**Behaviour**

- **Keyboard first.** A command palette (`⌘K`/`Ctrl+K`) reaches every destination and every
  action. `j`/`k` move through the feed, `Enter` opens, `Esc` closes, `?` lists the
  bindings. Every interactive element has a visible focus ring — in both themes.
- **Live data must not make the page jump.** New rows enter at a stable anchor, updated
  values flash briefly rather than animating, and nothing reorders under the cursor.
  Motion is 120–200ms and exists only to show causality; it respects
  `prefers-reduced-motion` by disappearing entirely.
- **Every state is designed**, not left to chance: loading (skeletons that match the real
  layout, never a spinner over a whole page), empty (what this screen will show and the one
  action that starts it), error (what failed, what it means, what to do), and stale (when
  the socket drops, the data is visibly marked as no longer live — this matters more here
  than anywhere else).
- **Destructive and irreversible actions** — withdraw, kill switch, delete a bot — are
  confirmed with the consequence spelled out in the confirmation, not a generic "Are you
  sure?".

**Components the design must define once and reuse**

Data table with sticky headers, column sorting and virtualized rows; stat tile; the cost
waterfall; sparkline; depth chart; P&L chart with a zero baseline that is always visible;
status pill; venue and chain badges; the command palette; the toast stack; and the form
kit (label, control, hint, error) used by every form in the product.

**Responsive**

The console is a desktop instrument and should be excellent at 1440px and above. It must
remain *usable* down to 768px by collapsing to a single column and swapping tables for
cards — not by shrinking the tables. Nothing may scroll the page horizontally; a wide table
scrolls inside its own container.

**Accessibility is part of done.** Keyboard reachable, focus visible, contrast at least
4.5:1 for text in both themes, live regions announcing status changes, and no meaning
carried by colour alone.

## 14. The step no agent can do

Both exchange adapters need credentials from their testnet environments, and creating them
requires a person with an account: **Binance Spot Testnet** (`testnet.binance.vision`,
sign in with GitHub, generate an HMAC key pair) and **OKX Demo Trading** (an OKX account,
demo mode, an API key with a passphrase).

So: build both adapters against **recorded fixtures**, and leave obtaining the keys to the
operator. Do not invent keys, do not commit them, and do not block the rest of the project
on them — everything except live CEX calls must be complete and testable without them.
Tests and `build` must pass with **no network and no keys**. When keys are missing the
affected venues report themselves as `unconfigured` in the health panel and the desk trades
the venues it does have; it does not error.

## 15. Testing

- **Rust:** unit tests beside the code; property tests for the AMM and book math; golden
  fixtures for the JSON contract. `cargo test --workspace` green with no network.
- **TypeScript:** unit tests for pure logic; integration tests for the API with a real
  Postgres schema (migrations applied) and fake adapters; the adapter conformance suite run
  against every venue and chain adapter.
- **End to end (Playwright, offline):** two specs — (1) create a bot, watch an opportunity
  appear in the feed and be refused with a visible reason, then adjust the policy and watch
  it be accepted and filled in paper mode; (2) upgrade a plan and see a previously locked
  strategy become available.
- **No test may require the network, a key, or a wall clock.** Time is injected. A test that
  sleeps to wait for something is a broken test.

## 16. Acceptance

The project is done when, on a clean checkout with no keys and no network:

1. `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` are green, and so are
   `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --workspace` and
   `cargo build --workspace`.
2. The engine, given a recorded snapshot where a spread exists but does not survive costs,
   refuses it and names the reason — and given one that does survive, produces a plan whose
   arithmetic a reviewer can check by hand from the journal entry.
3. A bot can run end to end in paper mode against recorded snapshots and produce trades, a
   P&L, and a journal.
4. The ledger's double-entry invariant holds across a randomized sequence of operations.
5. Plan entitlements are enforced server-side; a locked strategy returns `402` naming the
   plan that unlocks it.
6. Mainnet configuration is rejected at startup.
7. The console and the admin panel are complete per §11–§13, in both themes, keyboard
   navigable, with every state designed.

## 17. Not in this iteration

Say no to these explicitly rather than half-building them: mainnet execution of any kind,
custody of real assets, real payment processing (billing is modelled and tested, but the
provider is a fake adapter behind the same port), MEV/private mempools, flash loans,
smart-contract deployment, market making, and mobile apps.
