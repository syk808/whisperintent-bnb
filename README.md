# WhisperIntent BNB — Policy-Bounded Confidential AI Agent Treasury & NEAR Confidential Intents Router

**BNB Privacy Hackathon · NEAR Intents Track (`Confidential Intents` · Nomination: `Confidential Agents`, `$10,000 USD`)**

WhisperIntent BNB lets DAO treasuries and DeFi/Perp desks coordinate bounded AI-agent cross-chain swaps over **NEAR Confidential Intents** with on-chain BNB Smart Chain policy enforcement (`ConfidentialAgentMandate` v2) and verifying co-signer/relayer execution controls.

- **Live Interactive Studio & Verifier**: https://syk808.github.io/whisperintent-bnb/
- **BSC Testnet `ConfidentialAgentMandate` v2 (`4,872` B)**: [`0x9eadcb6e1d5deea4876cb2122493b5c707d39719`](https://testnet.bscscan.com/address/0x9eadcb6e1d5deea4876cb2122493b5c707d39719)
- **Live NEAR 1Click API**: `https://1click.chaindefuser.com` (`@defuse-protocol/one-click-sdk-typescript@0.1.26`)
- **Delegated AI Agent EOA**: `0x7B6BE6a82519E8E3483720dfC5943AeC9526D94e`
- **Isolated Relayer EOA**: `0x16579656D4e0b7a7253FB4307A95331f59892Eac`

---

## Architecture (Real NEAR Confidential Intents + On-Chain BSC Policy Guard v2)

1. **Real NEAR Confidential Intents SDK & Live Protocol Flow (`src/whisperIntentEngine.ts`)**
   - Dynamically fetches the live rotating salt from `intents.near.current_salt()` via NEAR Mainnet RPC (`252812b3`) and constructs exact 32-byte `VersionedNonce` payloads (`0x56,0x28,0xf6,0xc6 | 0x00 | salt(4) | deadline_le_ns(8) | start_le_ns(8) | random(7)`).
   - Signs empty-intent ERC-191 ownership proofs (`secp256k1:<base58>` with `v` normalized `27/28 -> 0/1`) and authenticates live against `POST https://1click.chaindefuser.com/v0/auth/authenticate` (**HTTP 201**) to obtain a `User-Session` JWT and read private shard balances via `GET /v0/account/balances` (**HTTP 200**).
   - Queries live BSC tokens via `GET /v0/tokens` (`9` active non-deprecated BSC tokens) and live quotes via `POST /v0/quote` (`dry: true`), verifying every quote's Ed25519 signature via official **`verifyQuoteSignature()`** from `@defuse-protocol/one-click-sdk-typescript@0.1.26` (plus tampered-quote rejection and non-JSON transport error resilience).

2. **Non-Custodial BSC Policy Guardian v2 (`contracts/ConfidentialAgentMandate.sol`)**
   - **Per-Mandate Salted Allowlist**: Asset allowlist entries are hashed off-chain with a per-mandate 32-byte salt (`keccak256(abi.encode("WhisperIntent:Asset:v1", mandateAssetSalt, nearAssetId))`) so observers cannot rainbow-table invert canonical BSC assets from on-chain storage.
   - **True Rolling 24-Hour Cap**: Uses 24 trailing hourly buckets (`rolling24hSpentUsdE6`) instead of a fixed UTC day boundary, eliminating 2× midnight burst exploits.
   - **Complete Revocation Kill-Switch**: `revokeMandate()` immediately blocks a compromised agent from BOTH new commits AND `confirmIntentSettlement()`, while still letting the mandate owner finalize legitimate in-flight receipts with randomly salted `blindedSettlementHash` commitments.
   - **Minimal Storage Footprint**: `IntentReceipt` storage and events retain only `blindedIntentHash`, salted `blindedSettlementHash`, tier flags, and rolling 24h budget accounting — never plaintext token pairs, recipients, or NEAR correlation IDs (commit calldata carries policy-checked USD notional and slippage parameters for trustless EVM verification).

3. **Real Unit & Solidity EVM Test Suite (`8/8 PASS`)**
   - `test/whisperintent.test.ts` verifies byte-for-byte `VersionedNonce` encoding, ERC-191 formatting, official `verifyQuoteSignature()` forgery rejection, non-JSON 502/429 quote parsing resilience, and 4 in-process `@ethereumjs/vm` Solidity EVM suites covering salted allowlists, `setAssetAllowlist`, high-s malleability rejection, true rolling 24h midnight rollover, post-revoke agent settlement lock, expiry enforcement, owner self-delegation rejection, and every custom error revert.

---

## Live BSC Testnet (`chainId 97`) & NEAR 1Click Verification Ledger

| Milestone | On-Chain / Live Protocol Evidence | BscScan / Status |
|---|---|---|
| **NEAR `intents.near` Auth & Private Balances** | Live `salt=252812b3` · `POST /v0/auth/authenticate` **HTTP 201** · `GET /v0/account/balances` **HTTP 200** | Verified live on `1click.chaindefuser.com` |
| **1Click Ed25519 Quote + Tamper + 401 Gate** | `100 USDT → 0.229742745 BNB ($99.61)` · `Ed25519=VALID` · tamper rejected · unauth `advanced` **HTTP 401** | Verified live (`@defuse-protocol/one-click-sdk-typescript@0.1.26`) |
| **`ConfidentialAgentMandate` v2 (`4,872` B)** | `0x9eadcb6e1d5deea4876cb2122493b5c707d39719` | [Deploy Tx](https://testnet.bscscan.com/tx/0x0732a12490a9b8a2cc4d0e37ac9ecf0485a703238682ba55e5e45a871a8bc03b) |
| **Mandate #1 Created (`$500/tx · $2K/24h`)** | Min tier `Basic`, 4 per-mandate salted BSC asset hashes, `maxSlippage=100 bps` | [Create Tx](https://testnet.bscscan.com/tx/0x5ac6ef7347f33b0e62223a3cfaf90d8891c832511b0123fc424b6fa59cba3466) |
| **On-Chain Negative Controls** | Public Downgrade → `0xe61bcfef` · Over-Cap (`$900 > $500`) → `0x2ee644d8` | 2/2 Reverted on BSC 97 |
| **Dry-Run Policy Commit #1 (`$99.90` · Confirmed)** | Live 1Click dry quote notional · salted settle hash (`223,625` gas) | [Commit](https://testnet.bscscan.com/tx/0xa7d2b0c57504aa8d6ccad5a11a5ec1e840c3722491768d188385c259953943f4) · [Settle](https://testnet.bscscan.com/tx/0xf20589c0e2f0ceb262fb370ea16086fd677e70cb3ffffb7d36f47d5d4253e200) |
| **Dry-Run Policy Commit #2 (`$250.00` · Pending)** | Synthetic policy demo (deploy-time rolling 24h budget snapshot: `$1,650.10`) | [Commit](https://testnet.bscscan.com/tx/0xa288ab2b41dd02cff7d3a0b327b143398ee0800c90487c1bc2c1152b410d9567) |

---

## Honest Privacy, Co-Signer Trust Boundary & Partner API Disclosure (NEAR ToS §7.1)

- **Co-Signer / Non-Custodial Trust Boundary**: `ConfidentialAgentMandate` is a non-custodial on-chain policy registry and does not verify NEAR Ed25519 solver quotes inside the EVM. In production, preventing a compromised agent from misreporting off-chain trade parameters requires pairing this contract with a verifying co-signer / custody vault / relayer that confirms the live Ed25519-signed 1Click quote matches the committed BSC policy parameters before releasing funds to the NEAR deposit address.
- **On-Chain Storage vs Calldata**: Contract storage and events store only per-mandate salted allowlist hashes, opaque `blindedIntentHash`, randomly salted `blindedSettlementHash`, tier flags, and rolling 24h hourly spend totals. Commit calldata still carries policy-checked USD notional and slippage parameters so the EVM enforces caps trustlessly.
- **NEAR Confidential Intents ToS §7.1 Boundaries**: Swap matching and solver fills settle privately on NEAR's private shard (`intents.far`). In foreign-to-foreign mode (`ORIGIN_CHAIN → DESTINATION_CHAIN` with `confidentiality: basic|advanced`), origin deposits and destination payouts remain public chain transactions that observers could correlate by timing and value. Full end-to-end balance shielding requires keeping balances inside `CONFIDENTIAL_INTENTS` private shard accounts.
- **Zero-Cost Dry-Run & API Auth Transparency**: Live `intents.near.current_salt()`, `POST /v0/auth/authenticate` (`HTTP 201`), `GET /v0/account/balances` (`HTTP 200`), `GET /v0/tokens`, and `public` dry quotes work permissionlessly at `$0` cost. Requesting `confidentiality: basic|advanced` quotes on `1click.chaindefuser.com/v0/quote` requires a NEAR Partner `X-API-Key` (`HTTP 401` without key, verified live); the Studio supports entering a Partner `X-API-Key` in browser memory only (`autoComplete="off"`, never persisted). All BSC Testnet receipts above are explicitly labeled dry-run policy demonstrations (zero real mainnet funds moved).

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
