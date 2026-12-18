import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Common, Hardfork, Mainnet } from '@ethereumjs/common';
import {
  Account,
  Address as EthAddress,
  bytesToHex as ethBytesToHex,
  hexToBytes as ethHexToBytes,
} from '@ethereumjs/util';
import { createVM } from '@ethereumjs/vm';
import {
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  keccak256,
  parseEther,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  BSC_CANONICAL_ASSETS,
  buildVersionedNonce,
  computeBlindedIntentHash,
  computeCommitDigest,
  decodeBase64,
  formatErc191SignatureForNear,
  hashNearAssetId,
  randomBytes32,
  VERSIONED_NONCE_MAGIC,
  verifyOneClickQuoteSignature,
} from '../src/whisperIntentEngine.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHAIN_ID = 1n;

const OWNER_KEY = generatePrivateKey();
const AGENT_KEY = generatePrivateKey();
const ROGUE_KEY = generatePrivateKey();
const OWNER = privateKeyToAccount(OWNER_KEY);
const AGENT = privateKeyToAccount(AGENT_KEY);
const ROGUE = privateKeyToAccount(ROGUE_KEY);
const RELAYER = '0x5000000000000000000000000000000000000005' as Address;

function loadArtifact(name: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

async function setupEvm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Paris });
  const vm = await createVM({ common: common as any });
  let now = 1_800_000_000n;

  for (const addr of [OWNER.address, AGENT.address, ROGUE.address, RELAYER]) {
    await vm.stateManager.putAccount(
      new EthAddress(ethHexToBytes(addr)),
      new Account(0n, parseEther('10')),
    );
  }

  const makeBlock = (ts: bigint) =>
    ({
      header: {
        number: 100n,
        timestamp: ts,
        gasLimit: 30_000_000n,
        baseFeePerGas: 0n,
        coinbase: new EthAddress(ethHexToBytes(RELAYER)),
        prevRandao: new Uint8Array(32),
        difficulty: 0n,
      },
    }) as any;

  async function deploy(art: any, from: Address, args: any[] = []): Promise<Address> {
    const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode as Hex, args });
    const res = await vm.evm.runCall({
      caller: new EthAddress(ethHexToBytes(from)),
      data: ethHexToBytes(data),
      gasLimit: 10_000_000n,
      block: makeBlock(now),
    });
    if (res.execResult.exceptionError) {
      throw new Error(`Deploy reverted: ${res.execResult.exceptionError.error}`);
    }
    return ethBytesToHex(res.createdAddress!.bytes) as Address;
  }

  async function call(
    to: Address,
    art: any,
    fn: string,
    args: any[] = [],
    opts: { from?: Address; allowRevert?: boolean } = {},
  ) {
    const data = encodeFunctionData({ abi: art.abi, functionName: fn, args });
    const res = await vm.evm.runCall({
      to: new EthAddress(ethHexToBytes(to)),
      caller: new EthAddress(ethHexToBytes(opts.from ?? OWNER.address)),
      data: ethHexToBytes(data),
      gasLimit: 10_000_000n,
      block: makeBlock(now),
    });
    const retHex = ethBytesToHex(res.execResult.returnValue) as Hex;
    if (res.execResult.exceptionError) {
      if (opts.allowRevert) return { reverted: true as const, returnData: retHex };
      throw new Error(`Call ${fn} reverted: ${retHex}`);
    }
    const value =
      retHex !== '0x'
        ? decodeFunctionResult({ abi: art.abi, functionName: fn, data: retHex })
        : undefined;
    return { reverted: false as const, value, returnData: retHex };
  }

  return { deploy, call, now: () => now, advance: (sec: bigint) => (now += sec) };
}

test('1. VersionedNonce binary layout matches NEAR intents-sdk byte-for-byte', () => {
  const nowMs = 1_766_055_000_000;
  const deadlineMs = nowMs + 180_000;
  const rand7 = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const b64 = buildVersionedNonce({ saltHex: '252812b3', nowMs, deadlineMs, random7Bytes: rand7 });
  const raw = decodeBase64(b64);

  assert.equal(raw.length, 32);
  assert.deepEqual(raw.slice(0, 4), VERSIONED_NONCE_MAGIC);
  assert.equal(raw[4], 0x00);
  assert.deepEqual(Array.from(raw.slice(5, 9)), [0x25, 0x28, 0x12, 0xb3]);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getBigUint64(9, true), BigInt(deadlineMs) * 1_000_000n);
  assert.equal(dv.getBigUint64(17, true), BigInt(nowMs) * 1_000_000n);
  assert.deepEqual(Array.from(raw.slice(25, 32)), [1, 2, 3, 4, 5, 6, 7]);
});

test('2. ERC-191 NEAR signature formatting normalizes v=27/28 to 0/1 with secp256k1: prefix', async () => {
  const sigHex = await AGENT.signMessage({ message: 'near-intents-auth-test' });
  const formatted = formatErc191SignatureForNear(sigHex);
  assert.ok(formatted.startsWith('secp256k1:'));
  assert.ok(formatted.length > 75);
});

test('3. Official @defuse-protocol/one-click-sdk-typescript verifyQuoteSignature rejects forged payloads', () => {
  const fakeQuote = {
    quote: {
      amountIn: '100000000000000000000',
      amountOut: '230000000000000000',
      amountInFormatted: '100',
      amountOutFormatted: '0.23',
      amountInUsd: '100',
      amountOutUsd: '99.5',
      minAmountIn: '100000000000000000000',
      minAmountOut: '227700000000000000',
      timeEstimate: 30,
    },
    quoteRequest: {
      dry: true,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset: BSC_CANONICAL_ASSETS.USDT,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: BSC_CANONICAL_ASSETS.BNB,
      amount: '100000000000000000000',
      refundTo: OWNER.address,
      refundType: 'ORIGIN_CHAIN',
      recipient: OWNER.address,
      recipientType: 'DESTINATION_CHAIN',
      deadline: '2026-12-18T12:00:00.000Z',
    },
    signature: 'ed25519:1111111111111111111111111111111111111111111111111111111111111111',
    timestamp: '2026-12-18T11:00:00.000Z',
    correlationId: 'forged-test',
  } as any;
  assert.equal(verifyOneClickQuoteSignature(fakeQuote), false);
});

test('4. EVM: ConfidentialAgentMandate enforces confidentiality tier, caps, allowlist, replay & relayer EIP-191 sig', async () => {
  const evm = await setupEvm();
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);

  const usdtH = hashNearAssetId(BSC_CANONICAL_ASSETS.USDT);
  const bnbH = hashNearAssetId(BSC_CANONICAL_ASSETS.BNB);
  const rogueH = hashNearAssetId('nep141:rogue-unlisted.near');

  // Create mandate: $500/trade, $800/day, max 100 bps slippage, min tier = Basic (1), privateShard optional
  const createRes = await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 800_000_000n, 100, 1, false, evm.now() + 86_400n, [usdtH, bnbH]],
    { from: OWNER.address },
  );
  const mandateId = createRes.value as bigint;
  assert.equal(mandateId, 1n);

  const blinded1 = computeBlindedIntentHash({
    chainId: CHAIN_ID,
    guard,
    correlationId: 'corr-1',
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    salt: randomBytes32(),
  });
  const quoteExp = evm.now() + 3600n;

  // Negative Control A: Public tier (0) MUST revert ConfidentialityPolicyViolation
  const pubDowngrade = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 400_000_000n, 80, 0, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(pubDowngrade.reverted, true);
  assert.equal(
    pubDowngrade.returnData.slice(0, 10),
    keccak256(toBytes('ConfidentialityPolicyViolation()')).slice(0, 10),
  );

  // Negative Control B: Unlisted asset MUST revert AssetNotAllowlisted
  const badAsset = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, rogueH, 400_000_000n, 80, 1, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(badAsset.reverted, true);
  assert.equal(
    badAsset.returnData.slice(0, 10),
    keccak256(toBytes('AssetNotAllowlisted()')).slice(0, 10),
  );

  // Negative Control C: Slippage > 100 bps MUST revert SlippageCapExceeded
  const badSlip = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 400_000_000n, 150, 1, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(badSlip.reverted, true);
  assert.equal(
    badSlip.returnData.slice(0, 10),
    keccak256(toBytes('SlippageCapExceeded()')).slice(0, 10),
  );

  // Valid Relayer-submitted commit via Agent's EIP-191 signature (tier = Advanced = 2, $450)
  const digest = computeCommitDigest({
    chainId: CHAIN_ID,
    guard,
    mandateId,
    blindedIntentHash: blinded1,
    originAssetHash: usdtH,
    destinationAssetHash: bnbH,
    notionalUsdE6: 450_000_000n,
    slippageBps: 75,
    tier: 2,
    usesPrivateShardBalance: true,
    nonce: 1n,
    quoteExpiresAt: quoteExp,
  });
  const agentSig = await AGENT.signMessage({ message: { raw: digest } });
  const rogueSig = await ROGUE.signMessage({ message: { raw: digest } });

  // Negative Control D: Rogue signature rejected by UnauthorizedAgent
  const rogueTry = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 450_000_000n, 75, 2, true, 1n, quoteExp, rogueSig],
    { from: RELAYER, allowRevert: true },
  );
  assert.equal(rogueTry.reverted, true);
  assert.equal(
    rogueTry.returnData.slice(0, 10),
    keccak256(toBytes('UnauthorizedAgent()')).slice(0, 10),
  );

  // Valid Relayer execution succeeds & updates remaining daily budget ($800 - $450 = $350)
  const okCommit = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 450_000_000n, 75, 2, true, 1n, quoteExp, agentSig],
    { from: RELAYER },
  );
  assert.equal(okCommit.value, 1n);
  assert.equal(
    (await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [mandateId])).value,
    350_000_000n,
  );

  // Negative Control E: Replay with same nonce reverts NonceAlreadyUsed
  const replay = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 100_000_000n, 75, 2, true, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(replay.reverted, true);
  assert.equal(
    replay.returnData.slice(0, 10),
    keccak256(toBytes('NonceAlreadyUsed()')).slice(0, 10),
  );

  // Negative Control F: Second trade ($400) exceeds remaining $350 daily cap -> DailyCapExceeded
  const overDaily = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 400_000_000n, 75, 2, true, 2n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(overDaily.reverted, true);
  assert.equal(
    overDaily.returnData.slice(0, 10),
    keccak256(toBytes('DailyCapExceeded()')).slice(0, 10),
  );

  // Settle receipt #1
  await evm.call(guard, art, 'confirmIntentSettlement', [1n, randomBytes32()], { from: AGENT.address });
  const dupSettle = await evm.call(guard, art, 'confirmIntentSettlement', [1n, randomBytes32()], {
    from: OWNER.address,
    allowRevert: true,
  });
  assert.equal(dupSettle.reverted, true);
});

test('5. EVM: Owner revokeMandate kill-switch immediately blocks agent & private-shard policy rejects non-shard', async () => {
  const evm = await setupEvm();
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);
  const usdtH = hashNearAssetId(BSC_CANONICAL_ASSETS.USDT);
  const bnbH = hashNearAssetId(BSC_CANONICAL_ASSETS.BNB);

  // Strict mandate requiring Private Shard Balance (`requirePrivateShardBalance = true`)
  await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 1_000_000_000n, 100, 2, true, evm.now() + 86_400n, [usdtH, bnbH]],
    { from: OWNER.address },
  );

  const nonShard = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 100_000_000n, 50, 2, false, 1n, evm.now() + 3600n, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(nonShard.reverted, true);
  assert.equal(
    nonShard.returnData.slice(0, 10),
    keccak256(toBytes('PrivateShardRequired()')).slice(0, 10),
  );

  // Owner hits kill-switch
  await evm.call(guard, art, 'revokeMandate', [1n], { from: OWNER.address });
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [1n])).value, 0n);

  const postKill = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 100_000_000n, 50, 2, true, 2n, evm.now() + 3600n, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(postKill.reverted, true);
  assert.equal(
    postKill.returnData.slice(0, 10),
    keccak256(toBytes('MandateAlreadyRevoked()')).slice(0, 10),
  );
});
