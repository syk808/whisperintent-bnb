import { verifyQuoteSignature, type QuoteResponse } from '@defuse-protocol/one-click-sdk-typescript';
import {
  bytesToHex,
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  parseAbiParameters,
  type Address,
  type Hex,
} from 'viem';

export const ONE_CLICK_BASE_URL = 'https://1click.chaindefuser.com';
export const NEAR_MAINNET_RPC = 'https://rpc.mainnet.near.org';
export const NEAR_PUBLIC_INTENTS_CONTRACT = 'intents.near';
export const NEAR_PRIVATE_SHARD_CONTRACT = 'intents.far';

// Exact 4-byte magic prefix from @defuse-protocol/intents-sdk expirable-nonce.ts
export const VERSIONED_NONCE_MAGIC = new Uint8Array([0x56, 0x28, 0xf6, 0xc6]);
export const VERSIONED_NONCE_VERSION = 0x00;

export const BSC_CANONICAL_ASSETS = {
  USDT: 'nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near',
  USDC: 'nep141:bnb-0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d.omdep.near',
  BNB: 'nep141:bnb.omdep.near',
  ASTER: 'nep141:bnb-0x000ae314e2a2172a039b26378814c252734f556a.omdep.near',
} as const;

export type ConfidentialityMode = 'public' | 'basic' | 'advanced';
export type ConfidentialityTierNum = 0 | 1 | 2;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes32(): Hex {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

const SALTED_ASSET_PARAMS = parseAbiParameters('string, bytes32, string');
const BLINDED_INTENT_PARAMS = parseAbiParameters('string, uint256, address, string, string, string, bytes32');
const BLINDED_SETTLE_PARAMS = parseAbiParameters('string, uint256, address, uint256, string, bytes32');
const COMMIT_DIGEST_PARAMS = parseAbiParameters(
  'string, uint256, address, uint256, bytes32, bytes32, bytes32, uint256, uint16, uint8, bool, uint256, uint64',
);

/**
 * Per-mandate salted NEAR asset allowlist hash preventing rainbow-table inversion over the
 * small set of canonical BSC assets. The 32-byte `mandateAssetSalt` stays off-chain with
 * the owner and authorized agent / co-signer.
 */
export function hashSaltedNearAssetId(assetId: string, mandateAssetSalt: Hex): Hex {
  return keccak256(encodeAbiParameters(SALTED_ASSET_PARAMS, ['WhisperIntent:Asset:v1', mandateAssetSalt, assetId]));
}

/**
 * Exact byte-for-byte mirror of @defuse-protocol/intents-sdk VersionedNonceBuilder:
 * [magic(4): 0x56,0x28,0xf6,0xc6][version(1): 0x00][salt(4)][deadline_le_ns(8)][start_le_ns(8)][random(7)] = 32 bytes.
 */
export function buildVersionedNonce(params: {
  saltHex: string;
  nowMs: number;
  deadlineMs: number;
  random7Bytes?: Uint8Array;
}): string {
  const cleanSalt = params.saltHex.replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{8}$/.test(cleanSalt)) {
    throw new Error(`Invalid 4-byte salt hex: ${params.saltHex}`);
  }
  const rand7 = params.random7Bytes ?? globalThis.crypto.getRandomValues(new Uint8Array(7));
  if (rand7.length !== 7) throw new Error('random7Bytes must be exactly 7 bytes');

  const buf = new Uint8Array(32);
  const dv = new DataView(buf.buffer);
  buf.set(VERSIONED_NONCE_MAGIC, 0);
  buf[4] = VERSIONED_NONCE_VERSION;
  buf.set(hexToBytes(`0x${cleanSalt}`), 5);
  dv.setBigUint64(9, BigInt(params.deadlineMs) * 1_000_000n, true);
  dv.setBigUint64(17, BigInt(params.nowMs) * 1_000_000n, true);
  buf.set(rand7, 25);
  return encodeBase64(buf);
}

/**
 * Fetches live rotating 4-byte salt from `intents.near.current_salt()` via NEAR Mainnet RPC.
 */
export async function fetchCurrentIntentsSalt(rpcUrl = NEAR_MAINNET_RPC): Promise<string> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'query',
      params: {
        request_type: 'call_function',
        finality: 'final',
        account_id: NEAR_PUBLIC_INTENTS_CONTRACT,
        method_name: 'current_salt',
        args_base64: 'e30=',
      },
    }),
  });
  if (!res.ok) throw new Error(`NEAR RPC HTTP ${res.status}`);
  const j = (await res.json()) as { result?: { result?: number[] } };
  if (!j.result?.result) throw new Error('Missing current_salt result from intents.near');
  const bytes = new Uint8Array(j.result.result);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as string;
}

/**
 * Formats an EVM ERC-191 65-byte hex signature into NEAR 1Click `secp256k1:<base58>` format
 * with recovery byte normalized from 27/28 to 0/1.
 */
export function formatErc191SignatureForNear(sigHex: Hex): string {
  const raw = new Uint8Array(hexToBytes(sigHex));
  if (raw.length !== 65) throw new Error(`Expected 65-byte ERC-191 signature, got ${raw.length}`);
  if (raw[64] >= 27) raw[64] -= 27;
  if (raw[64] !== 0 && raw[64] !== 1) throw new Error(`Invalid recovery byte: ${raw[64]}`);
  return `secp256k1:${encodeBase58(raw)}`;
}

export function buildEmptyAuthPayload(params: {
  evmAddress: Address;
  saltHex: string;
  nowMs: number;
  ttlSec?: number;
}): { payload: string; nonce: string; deadlineIso: string } {
  const deadlineMs = params.nowMs + (params.ttlSec ?? 180) * 1000;
  const nonce = buildVersionedNonce({
    saltHex: params.saltHex,
    nowMs: params.nowMs,
    deadlineMs,
  });
  const deadlineIso = new Date(deadlineMs).toISOString();
  const payload = JSON.stringify({
    signer_id: params.evmAddress.toLowerCase(),
    verifying_contract: NEAR_PUBLIC_INTENTS_CONTRACT,
    deadline: deadlineIso,
    nonce,
    intents: [],
  });
  return { payload, nonce, deadlineIso };
}

export async function authenticateNearConfidentialSession(params: {
  evmAddress: Address;
  signMessage: (message: string) => Promise<Hex>;
  saltHex?: string;
  baseUrl?: string;
}): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  saltHex: string;
  signerId: string;
}> {
  const saltHex = params.saltHex ?? (await fetchCurrentIntentsSalt());
  const { payload } = buildEmptyAuthPayload({
    evmAddress: params.evmAddress,
    saltHex,
    nowMs: Date.now(),
  });
  const sigHex = await params.signMessage(payload);
  const signature = formatErc191SignatureForNear(sigHex);

  const res = await fetch(`${params.baseUrl ?? ONE_CLICK_BASE_URL}/v0/auth/authenticate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      signedData: {
        standard: 'erc191',
        payload,
        signature,
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`NEAR 1Click auth failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
  };
  return { ...data, saltHex, signerId: params.evmAddress.toLowerCase() };
}

export async function fetchConfidentialBalances(
  accessToken: string,
  baseUrl = ONE_CLICK_BASE_URL,
): Promise<{ balances: Array<Record<string, unknown>> }> {
  const res = await fetch(`${baseUrl}/v0/account/balances`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Balances check failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as { balances: Array<Record<string, unknown>> };
}

export interface OneClickToken {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price: number;
  contractAddress?: string;
}

export async function fetchLiveBscTokens(baseUrl = ONE_CLICK_BASE_URL): Promise<OneClickToken[]> {
  const res = await fetch(`${baseUrl}/v0/tokens`);
  if (!res.ok) throw new Error(`Tokens fetch failed (${res.status})`);
  const all = (await res.json()) as OneClickToken[];
  return all.filter(
    (t) =>
      t.blockchain.toLowerCase() === 'bsc' &&
      !t.symbol.toUpperCase().includes('DEPRECATED'),
  );
}

export interface DryQuoteInput {
  originAsset: string;
  destinationAsset: string;
  amount: string;
  slippageToleranceBps: number;
  refundTo: Address;
  recipient: Address;
  confidentiality: ConfidentialityMode;
  usePrivateShardBalance?: boolean;
  partnerApiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export async function requestVerifiedDryQuote(input: DryQuoteInput): Promise<{
  status: number;
  ok: boolean;
  quoteResponse?: QuoteResponse;
  signatureValid: boolean;
  errorMessage?: string;
}> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (input.partnerApiKey?.trim()) {
    headers['X-API-Key'] = input.partnerApiKey.trim();
  }
  const depositType = input.usePrivateShardBalance ? 'CONFIDENTIAL_INTENTS' : 'ORIGIN_CHAIN';
  const refundType = input.usePrivateShardBalance ? 'CONFIDENTIAL_INTENTS' : 'ORIGIN_CHAIN';
  const recipientType = input.usePrivateShardBalance ? 'CONFIDENTIAL_INTENTS' : 'DESTINATION_CHAIN';

  const body = {
    dry: true,
    swapType: 'EXACT_INPUT',
    slippageTolerance: input.slippageToleranceBps,
    originAsset: input.originAsset,
    depositType,
    destinationAsset: input.destinationAsset,
    amount: input.amount,
    refundTo: input.usePrivateShardBalance ? input.refundTo.toLowerCase() : input.refundTo,
    refundType,
    recipient: input.usePrivateShardBalance ? input.recipient.toLowerCase() : input.recipient,
    recipientType,
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    confidentiality: input.confidentiality,
  };

  const fetchFn = input.fetchImpl ?? fetch;
  const res = await fetchFn(`${input.baseUrl ?? ONE_CLICK_BASE_URL}/v0/quote`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  const rawText = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const errMsg =
      typeof parsed?.message === 'string'
        ? parsed.message
        : rawText.trim().slice(0, 140) || `HTTP ${res.status}`;
    return {
      status: res.status,
      ok: false,
      signatureValid: false,
      errorMessage: errMsg,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      status: res.status,
      ok: false,
      signatureValid: false,
      errorMessage: '1Click API returned non-JSON success body',
    };
  }

  const quoteResponse = parsed as unknown as QuoteResponse;
  const signatureValid = verifyOneClickQuoteSignature(quoteResponse);
  return { status: res.status, ok: true, quoteResponse, signatureValid };
}

/**
 * Official Ed25519 signature verification via @defuse-protocol/one-click-sdk-typescript@0.1.26.
 */
export function verifyOneClickQuoteSignature(quoteResponse: QuoteResponse): boolean {
  try {
    return verifyQuoteSignature(quoteResponse);
  } catch {
    return false;
  }
}

export function computeBlindedIntentHash(params: {
  chainId: bigint;
  guard: Address;
  correlationId: string;
  originAsset: string;
  destinationAsset: string;
  salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(BLINDED_INTENT_PARAMS, [
      'WhisperIntent:Receipt:v1',
      params.chainId,
      params.guard,
      params.correlationId,
      params.originAsset,
      params.destinationAsset,
      params.salt,
    ]),
  );
}

/**
 * Salted blinded settlement hash — uses a fresh 32-byte random salt so publishing or knowing
 * any NEAR correlationId cannot correlate to the on-chain settlement hash.
 */
export function computeBlindedSettlementHash(params: {
  chainId: bigint;
  guard: Address;
  receiptId: bigint;
  correlationId: string;
  salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(BLINDED_SETTLE_PARAMS, [
      'WhisperIntent:Settle:v1',
      params.chainId,
      params.guard,
      params.receiptId,
      params.correlationId,
      params.salt,
    ]),
  );
}

export function computeCommitDigest(params: {
  chainId: bigint;
  guard: Address;
  mandateId: bigint;
  blindedIntentHash: Hex;
  saltedOriginAssetHash: Hex;
  saltedDestinationAssetHash: Hex;
  notionalUsdE6: bigint;
  slippageBps: number;
  tier: ConfidentialityTierNum;
  usesPrivateShardBalance: boolean;
  nonce: bigint;
  quoteExpiresAt: bigint;
}): Hex {
  return keccak256(
    encodeAbiParameters(COMMIT_DIGEST_PARAMS, [
      'WhisperIntent:Commit:v2',
      params.chainId,
      params.guard,
      params.mandateId,
      params.blindedIntentHash,
      params.saltedOriginAssetHash,
      params.saltedDestinationAssetHash,
      params.notionalUsdE6,
      params.slippageBps,
      params.tier,
      params.usesPrivateShardBalance,
      params.nonce,
      params.quoteExpiresAt,
    ]),
  );
}
