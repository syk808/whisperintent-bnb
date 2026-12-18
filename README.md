# WhisperIntent BNB — Policy-Bounded Confidential AI Agent Treasury & NEAR Confidential Intents Router

**BNB Privacy Hackathon · NEAR Intents Track (`Confidential Intents` · Nomination: `Confidential Agents`, `$10,000 USD`)**

WhisperIntent BNB lets DAO treasuries and DeFi/Perp managers delegate autonomous cross-chain rebalancing to AI agents over **NEAR Confidential Intents** without exposing strategy routes on public mempools or handing agents unbounded hot keys.

- **Live Interactive Studio & Verifier**: https://syk808.github.io/whisperintent-bnb/
- **BSC Testnet `ConfidentialAgentMandate` (`5,111` B)**: [`0xe736eb2ee1d2783ee6f849c8e5fbc5a5562a745f`](https://testnet.bscscan.com/address/0xe736eb2ee1d2783ee6f849c8e5fbc5a5562a745f)
- **Live NEAR 1Click API**: `https://1click.chaindefuser.com` (`@defuse-protocol/one-click-sdk-typescript@0.1.26`)
- **Delegated AI Agent EOA**: `0xc3a92F99119986e27897AC6a31E89837bE60eFd6`
- **Isolated Relayer EOA**: `0xAb53B1C5adBB34B1db3b3EbEF9529559051c2309`

---

## Architecture (Real NEAR Confidential Intents + On-Chain BSC Policy Guard)

1. **Real NEAR Confidential Intents SDK & Live Protocol Flow (`src/whisperIntentEngine.ts`)**
   - Dynamically fetches the live rotating salt from `intents.near.current_salt()` via NEAR Mainnet RPC (`252812b3`) and constructs exact 32-byte `VersionedNonce` payloads (`0x56,0x28,0xf6,0xc6 | 0x00 | salt(4) | deadline_le_ns(8) | start_le_ns(8) | random(7)`).
   - Signs empty-intent ERC-191 ownership proofs (`secp256k1:<base58>` with `v` normalized `27/28 -> 0/1`) and authenticates live against `POST https://1click.chaindefuser.com/v0/auth/authenticate` (**HTTP 201**) to obtain a `User-Session` JWT and read private shard balances via `GET /v0/account/balances` (**HTTP 200**).
   - Queries live BSC tokens via `GET /v0/tokens` (`9` active non-deprecated BSC tokens) and live quotes via `POST /v0/quote` (`dry: true`), verifying every quote's Ed25519 signature via official **`verifyQuoteSignature()`** from `@defuse-protocol/one-click-sdk-typescript@0.1.26` (plus tampered-quote negative control).

2. **Non-Custodial BSC Policy Guardian (`contracts/ConfidentialAgentMandate.sol`)**
   - Owners create bounded mandates (`maxNotionalPerTradeUsdE6`, rolling UTC-day `dailyCapUsdE6`, `maxSlippageBps <= 1000`, hashed allowlisted NEAR `assetId`s, `minConfidentiality` tier `Basic`/`Advanced`, optional `requirePrivateShardBalance`, expiry, and instant `revokeMandate()` kill-switch).
   - Relayer-compatible EIP-191 delegation (`ecrecover` with low-s malleability check + replay-protected nonces) stores only domain-bound `blindedIntentHash` and coarse USD risk-budget usage on BSC — zero plaintext recipients, routes, or NEAR correlation IDs leak on-chain.

3. **Real Unit & Solidity EVM Test Suite (`5/5 PASS`)**
   - `test/whisperintent.test.ts` verifies byte-for-byte `VersionedNonce` encoding, ERC-191 formatting, official `verifyQuoteSignature()` forgery rejection, and 2 in-process `@ethereumjs/vm` Solidity EVM suites covering every negative control (`ConfidentialityPolicyViolation`, `AssetNotAllowlisted`, `SlippageCapExceeded`, `UnauthorizedAgent`, `NonceAlreadyUsed`, `DailyCapExceeded`, `PrivateShardRequired`, `MandateAlreadyRevoked`).

---

## Live BSC Testnet (`chainId 97`) & NEAR 1Click Verification Ledger

| Milestone | On-Chain / Live Protocol Evidence | BscScan / Status |
|---|---|---|
| **NEAR `intents.near` Auth & Private Balances** | Live `salt=252812b3` · `POST /v0/auth/authenticate` **HTTP 201** · `GET /v0/account/balances` **HTTP 200** | Verified live on `1click.chaindefuser.com` |
| **1Click Ed25519 Quote + Tamper Guard** | `100 USDT → 0.229599589 BNB ($99.50)` · `Ed25519=VALID` · mutated `amountOut` rejected | Verified live (`@defuse-protocol/one-click-sdk-typescript@0.1.26`) |
| **`ConfidentialAgentMandate` (`5,111` B)** | `0xe736eb2ee1d2783ee6f849c8e5fbc5a5562a745f` | [Deploy Tx](https://testnet.bscscan.com/tx/0x748297d8efe01a631af416d3ac622b18eaf2ed628bee76948515741ccede2689) |
| **Mandate #1 Created (`$500/tx · $2K/day`)** | Min tier `Basic`, 4 allowlisted BSC asset hashes, `maxSlippage=100 bps` | [Create Tx](https://testnet.bscscan.com/tx/0x43689960c6ba2c88b26c28ef53134b8a99cdf3eddbe3aab5612900d99b35763a) |
| **On-Chain Negative Controls** | Public Downgrade → `0xe61bcfef` · Over-Cap (`$900 > $500`) → `0x2ee644d8` | 2/2 Reverted on BSC 97 |
| **Relayed Commit #1 (`$99.90` · Settled)** | Blinded hash `0x1ecbe7…bb8e` (`235,798` gas) | [Commit](https://testnet.bscscan.com/tx/0x235c56a7dbb57af58de237c1fab4c71a2a3525c2418a00365ff18960e380a622) · [Settle](https://testnet.bscscan.com/tx/0x88d0cdb3e85f39a2a1e06a5068429caa90a5eb96d11966d97870b423a7c9d712) |
| **Relayed Commit #2 (`$250.00` · Pending)** | Blinded hash `0x85bb27…21f6` (live remaining budget `$1,650.10`) | [Commit](https://testnet.bscscan.com/tx/0x4d48956d8944a1399cf022c3b7f7a30b4c520c3d72abe72a457429815e9cc7c2) |

---

## Honest Privacy & Partner API Scope Disclosure (NEAR Intents ToS §7.1)

- **Confidentiality Boundaries**: Under NEAR Confidential Intents, swap matching and solver execution settle privately on NEAR's private shard (`intents.far`). In foreign-to-foreign mode (`ORIGIN_CHAIN → DESTINATION_CHAIN` with `confidentiality: basic|advanced`), origin-chain deposits and destination-chain payouts remain public transactions that an observer could correlate by timing and amount. Full balance-to-balance confidentiality requires keeping funds inside `CONFIDENTIAL_INTENTS` private shard accounts authorized via signed intents.
- **API Auth Transparency**: Live `intents.near.current_salt()`, `POST /v0/auth/authenticate` (`HTTP 201`), `GET /v0/account/balances` (`HTTP 200`), `GET /v0/tokens`, and `public` dry-run quotes work permissionlessly at `$0` cost. Requesting `confidentiality: basic|advanced` quotes on `1click.chaindefuser.com/v0/quote` requires a NEAR Partner `X-API-Key` (`HTTP 401` without key, verified live); the interactive Studio supports entering a Partner `X-API-Key` in browser memory (never persisted) to execute live `basic`/`advanced` shard quotes directly.
- **Testnet Relayer Gas Disclosure**: In `scripts/deployAndProve.ts`, the ephemeral BSC Testnet deployer funded the separate Relayer EOA (`0xAb53…2309`) to verify contract-side EIP-191 relayer delegation (`msg.sender != agent`); production deployments use an independently funded relayer.

---

## Quickstart

```bash
npm ci
npm run compile
npm run typecheck
npm test
npm run build
```

License: **MIT**
