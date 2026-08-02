# polyglot-monorepo — how Rust and Node live in one repo, and what the gate runs

This repo holds a Cargo workspace and an npm workspace, both rooted at the repo root. The
gate runs **both halves**, and green means both agreed.

## Layout

```
Cargo.toml        [workspace] members = ["crates/*"]   ← must be at the ROOT
package.json      npm workspaces: ["apps/*", "packages/*"]
crates/           arb-core, arb-math, arb-engine, arb-cli
apps/             api (Fastify), web (React + Vite)
packages/         contracts (shared types + zod schemas), adapters
docs/
```

Both manifests live at the root. That is a hard requirement, not a preference: it is how the
gate discovers the Rust half.

## What the gate runs

From the repo root, in this order, fail-fast:

1. `committed` — your work is on the branch
2. `cargo check --workspace --all-targets`
3. `cargo fmt --all -- --check`
4. `cargo clippy --workspace --all-targets -- -D warnings`
5. `cargo test --workspace`
6. `cargo build --workspace`
7. `npm run typecheck`
8. `npm run lint`
9. `npm test`
10. `npm run build`

The four npm scripts must exist at the root and delegate to **every** workspace that defines
them (`npm run <name> --workspaces --if-present`). A workspace whose script is missing from
the root delegation is a workspace nobody checks.

Do not wrap cargo in npm scripts. The gate runs cargo itself; a `"test": "cargo test && vitest"`
root script means the Rust suite runs twice and doubles the slowest stage.

## Cost discipline — the gate is paid for on every attempt

- **Never commit `target/`, `node_modules/`, or `dist/`.** `.gitignore` them in the first
  task that creates them.
- Keep the Rust dependency list small and pure-Rust (see the rust-engine skill). Every crate
  added is added to every future gate run of every future task.
- Do not add a dependency to solve something the standard library does in ten lines.
- If a stage takes minutes, say so in the commit message so the next agent knows why.

## The contract between the halves

`packages/contracts` holds the zod schemas and TypeScript types for the engine's JSON
protocol. The Rust structs and these schemas describe the same thing, and **golden fixtures
in a shared directory are what keep them honest** — both sides read the same files in their
tests. Change the protocol on one side only and the fixtures fail, which is exactly the
point.

Version the protocol from day one: every request and response carries a `v` field, and the
CLI rejects a version it does not implement with a clear error rather than misreading it.

## Conventions

- TypeScript is strict; no `any` that is not `unknown` first, no non-null `!` without a
  comment justifying it.
- Rust follows the rust-engine skill: no `unwrap` outside tests, clippy clean at
  `-D warnings`, `cargo fmt` before committing.
- Database changes ship as **migrations only** — never `synchronize: true`, in any
  environment, including tests. Tests run migrations against a real Postgres.
- Every environment variable is read in **one** typed config module per app, validated at
  startup, with a clear error naming the variable when it is missing or invalid. Reading
  `process.env` deep inside a service is a defect.
