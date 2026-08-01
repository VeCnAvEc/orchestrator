# Drop — Project Spec

## 1. Goal
A tool for running a token airdrop honestly. You paste an allowlist of `address,amount`
lines; it validates and normalizes them, builds a **Merkle tree**, and gives you the root to
put in your claim contract plus a proof for every recipient. Anyone can then paste their
address into a **claim checker** and see what they are owed, with a proof that verifies
against the published root — without trusting the page that showed it to them.

This is a greenfield project. Build it end to end: the allowlist rules, the Merkle
implementation, the HTTP API, the web UI, and tests. Everything must typecheck, lint, test
and build green.

## 2. Stack (fixed — do not substitute)
- **Repo:** one npm workspace root with `backend/` and `frontend/`. Node 22 LTS.
- **Backend:** Fastify + TypeScript. No database server, no ORM (see §4).
- **Chain library:** `viem` — for `keccak256`, `encodeAbiParameters`, `isAddress`,
  `getAddress`, `parseUnits`, `formatUnits`. Pure TypeScript, no native modules, no Solidity
  compiler. **Do not add Hardhat, Foundry or `solc`** — this project ships no contract.
- **Frontend:** React + Vite + TypeScript + Tailwind CSS.
- **Tests:** Vitest in both packages; `jsdom` + `@testing-library/react` for components.
- **Lint:** ESLint flat config. **Typecheck:** `tsc --noEmit`.
- The repo root defines `typecheck`, `lint`, `test` and `build`, each delegating to every
  workspace that defines it. Those four are the gate.

## 3. The step no agent can do
The claim checker can optionally enrich an address with **live chain data** — its native
balance and its ENS name — through an RPC provider (Alchemy, Infura or similar). Getting
that provider key requires a person to sign up for an account; no agent can self-serve it,
and there is no free anonymous endpoint to fall back on.

So: build the enrichment against a **mocked client** and leave obtaining `RPC_URL` to the
operator. Do not invent a key, do not hardcode a public endpoint, and do not block the rest
of the project on it — enrichment is a bonus on top of a tool that is fully useful offline.

**Hard requirement:** all chain access sits behind one injected port, `ChainClient`
(`getBalance(address)`, `lookupEnsName(address)`), with a 3-second timeout. Every test uses
a fake. Tests and `build` must pass **with no network and no RPC key**. When the key is
missing or the call fails, the API returns the drop data with `chain: null` — never an error.

## 4. Storage (deliberately boring)
Persist to a single JSON file (`DROP_DATA_FILE`, default `./data/drops.json`) behind one
injected port, `DropStore`. No SQLite, no Postgres, no native modules.

- **Atomic writes** — serialize to a temp file in the same directory, then `rename` over the
  target. A crash mid-write must never leave a truncated file.
- **Serialized writes** — concurrent creates must not lose a drop; prove it with a test that
  fires ~30 concurrent creates and asserts all 30 survive.
- A missing or empty file is an empty list, not a crash.
- Tests point `DROP_DATA_FILE` at a temp directory and clean up after themselves.

### Stored shape
A **drop**: `id` (uuid), `name`, `chainId` (int), `tokenSymbol`, `tokenDecimals` (int 0–18),
`root` (0x-prefixed 32-byte hex), `entries` (see below), `totalAmount` (decimal **string** of
base units), `createdAt` (ISO-8601 UTC).

An **entry**: `address` (EIP-55 checksummed), `amount` (decimal **string** of base units).

## 5. Allowlist rules (pure functions, and unit-tested as such)
Turning pasted text into entries must be a **pure function** with no IO:

- Input is one entry per line: `address,amount`. Tabs, semicolons and extra spaces around the
  separator are accepted. Blank lines and lines starting with `#` are ignored.
- `amount` is a **human decimal string** ("12.5", "0.000001", "1000"). Convert to base units
  with the drop's `tokenDecimals` using `parseUnits` — **`bigint` only, never `number`,
  never `parseFloat`**. More decimal places than the token has is a rejected line, not a
  silent rounding.
- An address must be `0x` + 40 hex characters. Reject anything else; never "repair" it.
  Accept any casing, compare in lowercase, **store checksummed**.
- **Duplicate addresses (case-insensitively) are an error**, reported with both line numbers.
  Do not silently sum them and do not keep the last one — in an airdrop that is money moving.
- `0` amounts and negative amounts are rejected.
- The result is either `{ entries, totalAmount }` or a list of `{ line, input, reason }`
  problems. Parsing never throws and never partially applies.

## 6. Merkle tree (specified exactly, because a mismatch is unverifiable money)
Implement to this specification and to nothing else:

- **Leaf:** `keccak256(keccak256(abi.encode(address, uint256 amount)))` — the double hash is
  deliberate; a single hash lets an internal node be replayed as a leaf.
- **Pair hashing:** `keccak256(concat(sorted([a, b])))` — the two child hashes sorted
  ascending as bytes before concatenation. This is what OpenZeppelin's `MerkleProof.verify`
  expects, so the output is usable with a standard claim contract.
- **Odd node:** the last node of a level with an odd count is promoted unchanged to the next
  level (it is not duplicated, and it is not paired with itself).
- **Leaf order:** leaves are sorted ascending by their hash before the tree is built, so the
  same allowlist always yields the same root regardless of the order it was pasted in.
- A single-entry allowlist has that leaf's hash as its root, and an empty proof.
- **`verifyProof(root, address, amount, proof)` must be implemented independently** of tree
  construction — walking the proof and comparing to the root. A verifier that reuses the
  builder proves only that the code agrees with itself.
- Commit a **known-answer fixture**: a small allowlist with its expected root and one
  expected proof, checked into the repo. A refactor that changes the encoding must fail
  that test loudly.

## 7. Backend API
All routes under `/api`, JSON in and out, unknown fields rejected, 400 with a readable
message. All amounts cross the boundary as **decimal strings** — never JSON numbers.

- `POST /api/drops` — `{ name, chainId, tokenSymbol, tokenDecimals, allowlist }` where
  `allowlist` is the raw pasted text. On success 201 with the created drop (root, entry
  count, total). On invalid lines: 400 with the full problem list — every bad line at once,
  not just the first.
- `GET /api/drops` — every drop, newest first, without its entries (id, name, chain, token,
  root, entry count, total, createdAt).
- `GET /api/drops/:id` — the drop with its entries.
- `GET /api/drops/:id/proof/:address` — `{ address, amount, proof, root }` for a recipient,
  404 with a clear "not in this allowlist" message otherwise. Address lookup is
  case-insensitive.
- `GET /api/drops/:id/claim/:address` — the same, plus `chain: { balance, ensName } | null`
  from `ChainClient` (§3). Never fails because the chain call failed.
- `DELETE /api/drops/:id` — remove. 404 on unknown id.
- `GET /api/health` — `{ ok: true, drops: <count>, chain: "connected" | "no-rpc-url" }`.

Errors are `{ error: { message } }` with a correct status. Never leak a stack trace.

## 8. Frontend
Typed API client, no `any` at the boundary. Vite proxies `/api` to the backend.

- **New drop** — name, chain, token symbol, decimals, and a big textarea for the allowlist.
  On submit, invalid lines come back as an inline, line-numbered list you can fix in place —
  not a single toast saying "invalid input".
- **Drop page** — the root shown in full with a copy button (this is the value that goes into
  the contract), the entry count, the total in both base units and human units, and a
  searchable table of recipients.
- **Claim checker** — paste an address, get the amount owed, the proof (copyable JSON), and a
  green **"verified against the published root"** badge produced by re-running §6's verifier
  **in the browser**. If the address is not in the drop, say so plainly — that is a normal
  answer, not an error state.
- Chain enrichment, when available, shows the ENS name and native balance. When
  `chain: null`, show nothing rather than a scary placeholder.
- Show the network (`chainId` → a name) and make a testnet visibly a testnet.
- Addresses are truncated `0x1234…abcd` in tables only, always copyable in full.
- Every state is designed: loading, empty, invalid-allowlist, address-not-found, API down.
- Render all remote text as plain text — never `dangerouslySetInnerHTML`.

## 9. Design pass (a task of its own)
After the UI works, it gets a dedicated design pass — this is a tool people paste money into,
and it has to look like it can be trusted:

- Real **design tokens** (colour ramp, type scale, 4px spacing rhythm, radii, two shadows,
  two motion durations) in the Tailwind theme, defined once.
- Hierarchy: on a drop page the eye should land on the **root** first; on the claim checker,
  on the amount and the verification badge.
- Hashes, addresses and amounts in a tabular monospace face, aligned so digits line up.
- Consistent states (hover / focus-visible / active / disabled / loading / empty).
- Responsive down to a phone; the recipients table scrolls inside itself rather than pushing
  the page sideways.
- Light and dark, both deliberate, driven by `prefers-color-scheme`.
- Accessible: contrast ≥ 4.5:1, a visible focus ring on everything interactive, real semantic
  elements, `prefers-reduced-motion` respected. The verification badge must not rely on
  colour alone.

## 10. Testing (this is the acceptance gate)
- **Unit — allowlist parsing:** valid input, separators, comments, blank lines, bad address,
  bad casing, duplicate (both line numbers reported), zero, negative, too many decimals,
  amounts that need `bigint` (e.g. `1000000` at 18 decimals). This is the densest test target
  in the project.
- **Unit — Merkle:** the known-answer fixture (root + one proof), a single-entry tree, an
  odd number of leaves, order-independence (two shuffles of one allowlist give one root),
  every entry's proof verifies, and a **tampered amount or address fails verification**.
- **Unit — amounts:** `parseUnits`/`formatUnits` round-trip at 6 and 18 decimals with no
  precision loss; no `number` appears anywhere in the amount path.
- **Store:** atomic write survives a simulated mid-write crash; ~30 concurrent creates all
  survive; missing file reads as empty.
- **API integration:** the real Fastify app over a temp data file — create → get → proof for
  a member → 404 for a non-member → claim with a **fake** `ChainClient` → delete → 404 after.
  Also: a `ChainClient` that times out still returns the claim with `chain: null`.
- **Frontend components:** the claim checker renders a verified badge for a member and a
  plain "not in this drop" for a non-member.
- `typecheck`, `lint`, `test`, `build` green in both packages, **offline, with no RPC key**.

## 11. Acceptance criteria
- [ ] Root `npm run typecheck|lint|test|build` all green, with no network and no RPC key.
- [ ] Allowlist parsing is a pure, directly unit-tested function; every invalid line is
      reported at once with its line number and reason.
- [ ] Duplicate addresses are an error, not a silent merge.
- [ ] Token amounts are `bigint` end to end; a `number` never touches an amount.
- [ ] The Merkle root matches the committed known-answer fixture, and `verifyProof` is
      implemented independently of tree construction.
- [ ] Every entry's proof verifies against the root; tampering with the amount fails.
- [ ] The claim checker verifies the proof **in the browser** and shows why it trusts it.
- [ ] A missing RPC key degrades to `chain: null` and a `no-rpc-url` health status — never
      an error, and never a hardcoded endpoint.
- [ ] The store writes atomically and loses nothing under ~30 concurrent creates.
- [ ] `README.md` says how to run it, and that the RPC key is the operator's to obtain.

## 12. Out of scope
Writing, compiling or deploying any smart contract. Wallet connection, signing, sending
transactions, or moving any funds. Auth, multi-user, payments. Indexing, subgraphs,
databases, Docker, Playwright/e2e, deployment.

## 13. Notes for the agents
- Follow the **blockchain** skill; it is not decoration here. `bigint` only, checksummed
  addresses, keccak256 (not sha256), leaf encoding that matches what a contract would verify.
- Keep the two ports (`DropStore`, `ChainClient`) tiny and injected; both have fakes, and no
  test may touch the network.
- The allowlist/Merkle core, the HTTP API, the web UI and the chain enrichment are
  **independent** once the entry shape and the port signatures exist.
- Never invent an RPC key or hardcode a public node to "make it work". A missing key is a
  human step, not an obstacle to route around.
- Small commits, honest gate. Never weaken a test or a type to make something pass.
