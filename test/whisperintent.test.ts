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
  bytesToHex,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  hexToBytes,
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
  computeBlindedSettlementHash,
  computeCommitDigest,
  decodeBase64,
  formatErc191SignatureForNear,
  hashSaltedNearAssetId,
  randomBytes32,
  requestVerifiedDryQuote,
  VERSIONED_NONCE_MAGIC,
  verifyOneClickQuoteSignature,
} from '../src/whisperIntentEngine.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHAIN_ID = 1n;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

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

async function setupEvm(startTimestamp = 1_800_000_000n) {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Paris });
  const vm = await createVM({ common: common as any });
  let now = startTimestamp;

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

function makeHighSSignature(lowSigHex: Hex): Hex {
  const bytes = new Uint8Array(hexToBytes(lowSigHex));
  const sHex = bytesToHex(bytes.slice(32, 64));
  const s = BigInt(sHex);
  const highS = SECP256K1_N - s;
  const highSHex = `0x${highS.toString(16).padStart(64, '0')}` as Hex;
  bytes.set(hexToBytes(highSHex), 32);
  bytes[64] = bytes[64] === 27 ? 28 : 27;
  return bytesToHex(bytes);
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

test('4. requestVerifiedDryQuote gracefully handles non-JSON HTTP 502 HTML and plain-text 429', async () => {
  const html502 = await requestVerifiedDryQuote({
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    amount: '100',
    slippageToleranceBps: 50,
    refundTo: OWNER.address,
    recipient: OWNER.address,
    confidentiality: 'public',
    fetchImpl: (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as any,
  });
  assert.equal(html502.ok, false);
  assert.equal(html502.status, 502);
  assert.equal(html502.signatureValid, false);
  assert.match(html502.errorMessage ?? '', /502 Bad Gateway/);

  const text429 = await requestVerifiedDryQuote({
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    amount: '100',
    slippageToleranceBps: 50,
    refundTo: OWNER.address,
    recipient: OWNER.address,
    confidentiality: 'public',
    fetchImpl: (async () => new Response('Rate limit exceeded', { status: 429 })) as any,
  });
  assert.equal(text429.ok, false);
  assert.equal(text429.status, 429);
  assert.match(text429.errorMessage ?? '', /Rate limit exceeded/);
});

test('5. EVM: Salted allowlist, confidentiality tier, caps, replay, relayer EIP-191 sig & high-s rejection', async () => {
  const evm = await setupEvm();
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);

  const assetSalt = randomBytes32();
  const usdtH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDT, assetSalt);
  const bnbH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.BNB, assetSalt);
  const asterH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.ASTER, assetSalt);
  const rogueH = hashSaltedNearAssetId('nep141:rogue-unlisted.near', assetSalt);

  // Salted hashes differ from unsalted hashes of the same token
  assert.notEqual(usdtH, keccak256(toBytes(BSC_CANONICAL_ASSETS.USDT)));

  // Owner self-delegation rejected
  const selfDel = await evm.call(
    guard,
    art,
    'createMandate',
    [OWNER.address, 500_000_000n, 800_000_000n, 100, 1, false, evm.now() + 86_400n, [usdtH, bnbH]],
    { from: OWNER.address, allowRevert: true },
  );
  assert.equal(selfDel.reverted, true);
  assert.equal(selfDel.returnData.slice(0, 10), keccak256(toBytes('InvalidConfig()')).slice(0, 10));

  const createRes = await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 800_000_000n, 100, 1, false, evm.now() + 7n * 86_400n, [usdtH, bnbH]],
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

  // Public downgrade rejected
  const pubDowngrade = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 400_000_000n, 80, 0, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(pubDowngrade.reverted, true);
  assert.equal(pubDowngrade.returnData.slice(0, 10), keccak256(toBytes('ConfidentialityPolicyViolation()')).slice(0, 10));

  // Unlisted asset rejected; owner adds asterH via setAssetAllowlist then removes it
  const badAsset = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, rogueH, 400_000_000n, 80, 1, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(badAsset.reverted, true);
  assert.equal(badAsset.returnData.slice(0, 10), keccak256(toBytes('AssetNotAllowlisted()')).slice(0, 10));

  await evm.call(guard, art, 'setAssetAllowlist', [mandateId, asterH, true], { from: OWNER.address });
  assert.equal((await evm.call(guard, art, 'allowedAssetHashes', [mandateId, asterH])).value, true);
  await evm.call(guard, art, 'setAssetAllowlist', [mandateId, asterH, false], { from: OWNER.address });
  assert.equal((await evm.call(guard, art, 'allowedAssetHashes', [mandateId, asterH])).value, false);

  // Slippage > 100 bps rejected
  const badSlip = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 400_000_000n, 150, 1, false, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(badSlip.reverted, true);
  assert.equal(badSlip.returnData.slice(0, 10), keccak256(toBytes('SlippageCapExceeded()')).slice(0, 10));

  // Valid Relayer commit via Agent EIP-191 signature
  const digest = computeCommitDigest({
    chainId: CHAIN_ID,
    guard,
    mandateId,
    blindedIntentHash: blinded1,
    saltedOriginAssetHash: usdtH,
    saltedDestinationAssetHash: bnbH,
    notionalUsdE6: 450_000_000n,
    slippageBps: 75,
    tier: 2,
    usesPrivateShardBalance: true,
    nonce: 1n,
    quoteExpiresAt: quoteExp,
  });
  const agentSig = await AGENT.signMessage({ message: { raw: digest } });
  const highSSig = makeHighSSignature(agentSig);
  const rogueSig = await ROGUE.signMessage({ message: { raw: digest } });

  // High-s malleable signature rejected with InvalidSignature
  const highSTry = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 450_000_000n, 75, 2, true, 1n, quoteExp, highSSig],
    { from: RELAYER, allowRevert: true },
  );
  assert.equal(highSTry.reverted, true);
  assert.equal(highSTry.returnData.slice(0, 10), keccak256(toBytes('InvalidSignature()')).slice(0, 10));

  // Rogue signature rejected with UnauthorizedAgent
  const rogueTry = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 450_000_000n, 75, 2, true, 1n, quoteExp, rogueSig],
    { from: RELAYER, allowRevert: true },
  );
  assert.equal(rogueTry.reverted, true);
  assert.equal(rogueTry.returnData.slice(0, 10), keccak256(toBytes('UnauthorizedAgent()')).slice(0, 10));

  // Valid Relayer commit succeeds ($800 - $450 = $350 remaining)
  const okCommit = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 450_000_000n, 75, 2, true, 1n, quoteExp, agentSig],
    { from: RELAYER },
  );
  assert.equal(okCommit.value, 1n);
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [mandateId])).value, 350_000_000n);

  // Replay nonce rejected
  const replay = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [mandateId, blinded1, usdtH, bnbH, 100_000_000n, 75, 2, true, 1n, quoteExp, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(replay.reverted, true);
  assert.equal(replay.returnData.slice(0, 10), keccak256(toBytes('NonceAlreadyUsed()')).slice(0, 10));
});

test('6. EVM: True rolling 24h cap prevents UTC-midnight 2x burst and unlocks after 24 hours', async () => {
  // Start at 23:59:50 UTC (10 seconds before UTC midnight!)
  const startUtc = 20_800n * 86_400n + 86_390n;
  const evm = await setupEvm(startUtc);
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);
  const salt = randomBytes32();
  const usdtH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDT, salt);
  const bnbH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.BNB, salt);

  await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 500_000_000n, 100, 1, false, evm.now() + 7n * 86_400n, [usdtH, bnbH]],
    { from: OWNER.address },
  );

  // Spend 100% ($500) at 23:59:50 UTC
  await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 500_000_000n, 50, 1, false, 1n, evm.now() + 3600n, '0x'],
    { from: AGENT.address },
  );
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [1n])).value, 0n);

  // Advance 20 seconds across UTC midnight (00:00:10 UTC next day) -> MUST STILL BE BLOCKED!
  evm.advance(20n);
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [1n])).value, 0n);
  const midnightBurst = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 100_000_000n, 50, 1, false, 2n, evm.now() + 3600n, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(midnightBurst.reverted, true);
  assert.equal(midnightBurst.returnData.slice(0, 10), keccak256(toBytes('DailyCapExceeded()')).slice(0, 10));

  // Advance full 24 hours past the original hour bucket -> budget unlocks!
  evm.advance(24n * 3600n);
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [1n])).value, 500_000_000n);
  const after24h = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 200_000_000n, 50, 1, false, 3n, evm.now() + 3600n, '0x'],
    { from: AGENT.address },
  );
  assert.equal(after24h.value, 2n);
});

test('7. EVM: revokeMandate kill-switch blocks revoked agent on BOTH new commits AND confirmIntentSettlement while owner can finalize', async () => {
  const evm = await setupEvm();
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);
  const salt = randomBytes32();
  const usdtH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDT, salt);
  const bnbH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.BNB, salt);

  await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 1_000_000_000n, 100, 1, false, evm.now() + 86_400n, [usdtH, bnbH]],
    { from: OWNER.address },
  );

  // Agent commits Receipt #1 (unsettled)
  await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 200_000_000n, 50, 1, false, 1n, evm.now() + 3600n, '0x'],
    { from: AGENT.address },
  );

  // Owner triggers kill-switch
  await evm.call(guard, art, 'revokeMandate', [1n], { from: OWNER.address });
  assert.equal((await evm.call(guard, art, 'remainingDailyBudgetUsdE6', [1n])).value, 0n);

  // Revoked agent CANNOT commit new intent
  const postKillCommit = await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 100_000_000n, 50, 1, false, 2n, evm.now() + 3600n, '0x'],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(postKillCommit.reverted, true);
  assert.equal(postKillCommit.returnData.slice(0, 10), keccak256(toBytes('MandateAlreadyRevoked()')).slice(0, 10));

  // Revoked agent CANNOT settle Receipt #1 with fabricated settlement hash!
  const fakeSettle = computeBlindedSettlementHash({
    chainId: CHAIN_ID,
    guard,
    receiptId: 1n,
    correlationId: 'fake',
    salt: randomBytes32(),
  });
  const revokedSettle = await evm.call(
    guard,
    art,
    'confirmIntentSettlement',
    [1n, fakeSettle],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(revokedSettle.reverted, true);
  assert.equal(revokedSettle.returnData.slice(0, 10), keccak256(toBytes('MandateAlreadyRevoked()')).slice(0, 10));

  // Owner CAN still finalize legitimate in-flight Receipt #1, and duplicate settle reverts
  const realSettle = computeBlindedSettlementHash({
    chainId: CHAIN_ID,
    guard,
    receiptId: 1n,
    correlationId: 'real-corr',
    salt: randomBytes32(),
  });
  await evm.call(guard, art, 'confirmIntentSettlement', [1n, realSettle], { from: OWNER.address });
  const dupSettle = await evm.call(guard, art, 'confirmIntentSettlement', [1n, realSettle], {
    from: OWNER.address,
    allowRevert: true,
  });
  assert.equal(dupSettle.reverted, true);
  assert.equal(dupSettle.returnData.slice(0, 10), keccak256(toBytes('AlreadySettled()')).slice(0, 10));
});

test('8. EVM: Strict requirePrivateShardBalance rejects non-shard commits & expired mandate blocks agent settlement', async () => {
  const evm = await setupEvm();
  const art = loadArtifact('ConfidentialAgentMandate');
  const guard = await evm.deploy(art, OWNER.address);
  const salt = randomBytes32();
  const usdtH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDT, salt);
  const bnbH = hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.BNB, salt);

  await evm.call(
    guard,
    art,
    'createMandate',
    [AGENT.address, 500_000_000n, 1_000_000_000n, 100, 2, true, evm.now() + 7200n, [usdtH, bnbH]],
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
  assert.equal(nonShard.returnData.slice(0, 10), keccak256(toBytes('PrivateShardRequired()')).slice(0, 10));

  // Commit valid shard intent, then let mandate expire
  await evm.call(
    guard,
    art,
    'commitConfidentialIntent',
    [1n, randomBytes32(), usdtH, bnbH, 100_000_000n, 50, 2, true, 1n, evm.now() + 3600n, '0x'],
    { from: AGENT.address },
  );
  evm.advance(8000n);

  const expiredAgentSettle = await evm.call(
    guard,
    art,
    'confirmIntentSettlement',
    [1n, randomBytes32()],
    { from: AGENT.address, allowRevert: true },
  );
  assert.equal(expiredAgentSettle.reverted, true);
  assert.equal(expiredAgentSettle.returnData.slice(0, 10), keccak256(toBytes('MandateOrQuoteExpired()')).slice(0, 10));
});
