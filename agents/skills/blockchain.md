---
name: blockchain
description: Working with on-chain data, token amounts, addresses, hashing, Merkle proofs, signatures and RPC providers. Use when a task touches wallets, tokens, balances, transactions, signatures, airdrops/allowlists, or any chain client. Followed by the backend, frontend, qa and security roles.
---

# Blockchain

On-chain state is **money, and it is final**. There is no support desk, no rollback and no
"we'll fix it in the next release" — a wrong amount, a wrong address or a leaked key is a
permanent loss that belongs to a real person. Write this code the way you would write it if
the balance were yours.

Most of what follows is not blockchain theory; it is the short list of things that actually
go wrong.

## Amounts: integers only, always

- **Never use `number`, `float` or `parseFloat` for a token amount.** `0.1 + 0.2` is the
  classic joke; on a token with 18 decimals it is a real, unrecoverable transfer error.
  Everything on-chain is an integer of the smallest unit — use `bigint` end to end.
- Amounts cross the boundary as **decimal strings**, never as JSON numbers: `1e21` loses
  precision silently, and `JSON.parse` will hand you a `number` before you can stop it.
- Convert exactly once, at the edge: `parseUnits(input, decimals)` in, `formatUnits(value,
  decimals)` out. Everything in between is base units.
- **Decimals belong to the token, not to the chain.** ETH and most ERC-20s are 18, USDC and
  USDT are 6, WBTC is 8. Never hardcode 18; read it, store it next to the amount, and pass
  it around with the amount.
- Rounding is a decision, not a default. Truncate toward zero unless the task says
  otherwise, and never round *up* on the user's behalf — that invents money.
- Compare and sum with `bigint`. Do not sort amounts by their string form.

## Addresses

- Validate before you trust: `0x` + 40 hex characters. Reject anything else at the edge
  with a clear message; never "clean up" a malformed address.
- **Normalize for comparison, checksum for display.** Compare and use as map keys in
  lowercase; render as an EIP-55 checksummed address. Two spellings of the same address
  must never become two entries — deduplicate on the lowercase form.
- Truncate (`0x1234…abcd`) only in the UI, never in storage, never before hashing, and let
  the user copy or hover for the full value.
- The zero address `0x0000…0000` is a real value with real meaning (burn, "unset"). Decide
  explicitly whether it is allowed; do not let it through by accident.
- ENS names are display sugar and can change hands. Resolve them for convenience, but the
  address is what is authoritative — never use a name as an identity or a key.

## Keys and secrets — the bright line

- **Never generate, request, log, print, commit or hardcode a private key or seed phrase.**
  Not in a test fixture, not in `.env.example`, not "temporarily". A key that touches a repo
  is a burned key.
- Signing belongs to the user's wallet. Your code prepares data to sign and verifies what
  comes back; it does not hold key material.
- **Never move real funds, deploy to mainnet, or sign anything with real value on your own.**
  If the task needs a funded key, a paid RPC key, an exchange account or an API signup, that
  is a step only a human can take — escalate it (` ```needs-human `) instead of inventing a
  credential or faking your way around it.
- Testnet keys are still keys. Treat them the same; people reuse them.

## Hashing and Merkle proofs

- **`keccak256` is not `sha3-256` and not `sha256`.** Ethereum uses keccak256 (the original
  padding). Getting this wrong produces a plausible-looking hash that verifies nowhere.
- Use a maintained library (`viem`, `ethers`, `@noble/hashes`). Do not hand-roll a hash, a
  curve or an encoder.
- Hash the **bytes**, not the display string: the input to a leaf is an ABI encoding, not
  `${address}${amount}`. If a contract will verify your proof, your leaf encoding must match
  its `abi.encode(...)` exactly — same types, same order.
- Double-hash leaves (`keccak256(keccak256(abi.encode(...)))`) when the verifier expects it
  (OpenZeppelin's standard tree does). A single hash makes internal nodes forgeable as
  leaves — the second-preimage attack.
- Say out loud whether pair hashing is **sorted** (commutative, what OpenZeppelin's
  `MerkleProof.verify` expects) or positional, and how an odd node at a level is handled.
  Both choices are fine; a mismatch between builder and verifier is not.
- A proof is only meaningful **against a specific root**. Store, transmit and check the root
  with the proof, and treat a duplicated leaf as a bug in the input, not a curiosity.
- Verification must be implemented independently of tree construction, or the test proves
  nothing but that the code agrees with itself. Commit a **known-answer fixture**: a small
  allowlist with its expected root, so a refactor cannot silently change the encoding.

## Signatures

- Use EIP-191 (`personal_sign`) or EIP-712 typed data; never ask a user to sign opaque bytes.
- Verify by **recovering the address** and comparing it to the expected signer, lowercase.
- Bind every signature to its context: `chainId`, the verifying contract, a `nonce` and a
  `deadline`. Without them the same signature replays on another chain, another contract or
  a second time.
- A signature proves control of a key at some point. It does not prove intent later, and it
  does not expire on its own.

## RPC providers and chain reads

- The chain is a **remote, rate-limited, occasionally wrong dependency**. Put it behind one
  injected port (`ChainClient`) with a timeout, retries with backoff, and a clear failure
  mode. Never scatter `fetch` calls to a node across the codebase.
- **Never call a live RPC from a test.** Fakes and recorded fixtures only; the gate has no
  network and no API key, and a test that depends on mainnet state is a test that fails on a
  random Tuesday.
- Recent blocks are provisional. Reorgs happen — require confirmations before treating a
  read as settled, and say in the UI when data is unconfirmed or stale.
- `chainId` is part of every piece of chain data. Store it with the data, show it in the UI,
  and default to a testnet — never silently to mainnet.
- Provider keys are secrets: they go in env vars, never in the frontend bundle, never in a
  commit. A key visible in a client build is a key that gets abused.

## Randomness

Anything that guards value must come from a CSPRNG (`crypto.randomBytes`, `crypto.getRandomValues`).
`Math.random()` is never acceptable for a nonce, a salt, an id that must be unguessable, or
anything resembling a secret. On-chain, block data (`blockhash`, `timestamp`) is not random
either — it is chosen by whoever produces the block.

## Smart contracts, if the task includes them

- Use audited building blocks (OpenZeppelin). Do not write your own ERC-20, access control
  or Merkle verifier from scratch unless the task is explicitly to write one.
- Checks → effects → interactions, in that order. Any external call can re-enter you.
- No unbounded loops over user-controlled arrays; gas is a hard limit and a griefing vector.
- Test against a local in-process network with real transactions, including the failure
  paths (revert reasons, access control, edge amounts, zero, max).
- **Deployment is a human step.** Prepare the script and the parameters; do not deploy.

## In the UI

- Show the amount with its token symbol and correct decimals; never show a float artifact
  like `0.30000000000000004`. Show the full precision on demand.
- Show the network, and make it obvious when it is a testnet.
- Make irreversible actions look irreversible: name the exact amount, the exact recipient
  and the exact network in the confirmation, not "Confirm?".
- Never render remote or user-supplied text as HTML, and never auto-open a URL that came
  from chain data.
