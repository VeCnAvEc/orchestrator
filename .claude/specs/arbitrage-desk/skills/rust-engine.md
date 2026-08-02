# rust-engine — the deterministic half

The Rust workspace is the part of this system that must be *provably* right. Everything in
it is a pure function of its input. That is what makes it testable, fast, and safe to trust
with sizing decisions.

## The boundary, and why it is absolute

**The engine performs no I/O.** No sockets, no files, no environment, no global clock, no
randomness. It takes a snapshot as JSON and returns decisions as JSON.

Practical consequences, all of them non-negotiable:

- **Do not add chain or exchange SDKs to any crate.** No `solana-sdk`, no `alloy`/`ethers`,
  no `reqwest`, no `tokio` in the math and engine crates. Their dependency trees take longer
  to compile than the gate's whole budget, and none of that code belongs on this side.
  Chain and exchange I/O is TypeScript's job, using `viem` and `@solana/web3.js`.
- **Keep dependencies pure Rust.** Nothing with a C build script. `serde`, `serde_json`,
  `thiserror`, `rust_decimal`, `proptest` are the expected set; adding anything else needs a
  reason in the commit message.
- Time, prices, balances and limits arrive as parameters. If a function needs "now", it
  takes it as an argument.

## Crate responsibilities

- `arb-core` — domain types, the money types from the money skill, errors. No logic that can
  fail in an interesting way.
- `arb-math` — AMM and order-book mathematics. Pure, integer, exhaustively tested.
- `arb-engine` — detection, sizing, risk, plan construction. Composes `arb-math`; contains
  no math of its own worth testing separately.
- `arb-cli` — the only crate that touches stdin/stdout. Thin: parse a line, dispatch, print.
  Logic here is a smell.

A crate that needs something from a crate above it in this list is a design error; fix the
design, do not add the dependency.

## Errors

- `thiserror` for library errors, one enum per crate, variants that name the situation
  (`InsufficientLiquidity`, `TickDataIncomplete`), not the symptom (`InvalidInput`).
- **No `unwrap` or `expect` outside tests.** Clippy is configured to deny them. An `unwrap`
  in the engine is a panic in production and a lost position.
- No `panic!` for control flow. Arithmetic uses checked operations; an overflow is an error
  value, never a wrap or an abort.

## Tests

- Unit tests beside the code, in `#[cfg(test)] mod tests`.
- **Property tests** for anything mathematical, with `proptest`:
  - quote then inverse-quote returns the original size within one unit;
  - price impact is monotonically non-decreasing in size;
  - walking a book never fills more than the book's depth;
  - the optimal size is never larger than the size that exhausts the balance.
- **Golden fixtures** for the JSON contract: a directory of request/response pairs that both
  the Rust tests and the TypeScript contract tests read. A schema that drifts silently from
  the struct is the failure mode this design would otherwise invite — the fixtures are what
  prevent it.
- Every bug fixed gets the failing case as a test first.

## What the gate runs

`cargo check --workspace --all-targets`, `cargo fmt --all --check`,
`cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`,
`cargo build --workspace`.

**Clippy denies warnings.** Do not silence a lint with `#[allow]` to get the gate green;
either fix it or, if the lint is genuinely wrong here, allow it at the narrowest possible
scope with a comment saying why. A file-level or crate-level `allow` needs a very good
reason.

`cargo fmt` is not optional and is not a matter of preference — run it before committing.
