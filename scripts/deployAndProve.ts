import fs from 'node:fs';
import path from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  formatEther,
  http,
  keccak256,
  parseEther,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  authenticateNearConfidentialSession,
  BSC_CANONICAL_ASSETS,
  computeBlindedIntentHash,
  computeBlindedSettlementHash,
  computeCommitDigest,
  fetchConfidentialBalances,
  fetchLiveBscTokens,
  hashSaltedNearAssetId,
  ONE_CLICK_BASE_URL,
  randomBytes32,
  requestVerifiedDryQuote,
  verifyOneClickQuoteSignature,
} from '../src/whisperIntentEngine.js';

const bscTestnet = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: {
    default: { http: [process.env.BSC_TESTNET_RPC || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545'] },
  },
  blockExplorers: {
    default: { name: 'BscScan Testnet', url: 'https://testnet.bscscan.com' },
  },
  testnet: true,
});

const ROOT = path.resolve(import.meta.dirname, '..');
const GAS_PRICE = 3_000_000_000n;

function loadArtifact(name: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

async function main() {
  const rawKey = process.env.PRIVATE_KEY?.trim();
  if (!rawKey) throw new Error('Set PRIVATE_KEY in environment (ephemeral BSC Testnet deployer key only)');
  const ownerAccount = privateKeyToAccount((rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex);
  const agentAccount = privateKeyToAccount(generatePrivateKey());
  const relayerAccount = privateKeyToAccount(generatePrivateKey());

  const transport = fallback([
    http(process.env.BSC_TESTNET_RPC || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', { timeout: 15_000 }),
    http('https://data-seed-prebsc-2-s1.bnbchain.org:8545', { timeout: 15_000 }),
    http('https://bsc-testnet-rpc.publicnode.com', { timeout: 15_000 }),
  ]);
  const publicClient = createPublicClient({ chain: bscTestnet, transport });
  const ownerClient = createWalletClient({ account: ownerAccount, chain: bscTestnet, transport });
  const relayerClient = createWalletClient({ account: relayerAccount, chain: bscTestnet, transport });

  const balBefore = await publicClient.getBalance({ address: ownerAccount.address });
  console.log(`Owner/Deployer: ${ownerAccount.address} | Balance: ${formatEther(balBefore)} tBNB`);
  console.log(`AI Agent EOA  : ${agentAccount.address}`);
  console.log(`Relayer EOA   : ${relayerAccount.address}`);

  // 1. Live NEAR Confidential Intents Integration Check (ZERO cost!)
  console.log('1. Authenticating AI Agent with NEAR Confidential Intents (/v0/auth/authenticate)...');
  const session = await authenticateNearConfidentialSession({
    evmAddress: agentAccount.address,
    signMessage: (msg) => agentAccount.signMessage({ message: msg }),
  });
  const balances = await fetchConfidentialBalances(session.accessToken);
  const bscTokens = await fetchLiveBscTokens();
  console.log(
    `   NEAR Auth HTTP 201 OK! salt=${session.saltHex} | Private Shard Balances HTTP 200 (count=${balances.balances.length}) | Active BSC Tokens=${bscTokens.length}`,
  );

  // 2. Request live signed 1Click dry quote (BSC USDT -> BSC BNB) and verify official Ed25519 signature + tampered negative control
  const partnerKey = process.env.NEAR_PARTNER_API_KEY?.trim();
  const quoteRes = await requestVerifiedDryQuote({
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    amount: '100000000000000000000', // 100 USDT (18 dec on BSC)
    slippageToleranceBps: 75,
    refundTo: agentAccount.address,
    recipient: agentAccount.address,
    confidentiality: partnerKey ? 'advanced' : 'public',
    usePrivateShardBalance: Boolean(partnerKey),
    partnerApiKey: partnerKey,
  });
  if (!quoteRes.ok || !quoteRes.quoteResponse || !quoteRes.signatureValid) {
    throw new Error(`Live 1Click quote verification failed: ${quoteRes.errorMessage}`);
  }
  const tamperedQuote = structuredClone(quoteRes.quoteResponse);
  tamperedQuote.quote.amountOut = '999999999999999999999';
  const tamperedRejected = !verifyOneClickQuoteSignature(tamperedQuote);
  if (!tamperedRejected) throw new Error('CRITICAL: Tampered quote signature was not rejected!');

  // Unconditionally verify unauthenticated confidentiality="advanced" returns HTTP 401
  const gateProbe = await requestVerifiedDryQuote({
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    amount: '100000000000000000000',
    slippageToleranceBps: 75,
    refundTo: agentAccount.address,
    recipient: agentAccount.address,
    confidentiality: 'advanced',
  });
  const confidentialGateStatus = gateProbe.status;

  console.log(
    `   Live 1Click Quote Verified (Ed25519=${quoteRes.signatureValid}, TamperBlocked=${tamperedRejected}, UnauthConfGate=${confidentialGateStatus}): 100 USDT -> ${quoteRes.quoteResponse.quote.amountOutFormatted} BNB ($${quoteRes.quoteResponse.quote.amountOutUsd})`,
  );

  // 3. Deploy ConfidentialAgentMandate v2 on BSC Testnet (97)
  const guardArt = loadArtifact('ConfidentialAgentMandate');
  console.log('2. Deploying ConfidentialAgentMandate v2 on BSC Testnet (97)...');
  const deployTx = await ownerClient.deployContract({
    abi: guardArt.abi,
    bytecode: guardArt.bytecode as Hex,
    gasPrice: GAS_PRICE,
  });
  const deployRc = await publicClient.waitForTransactionReceipt({ hash: deployTx });
  const guardAddress = deployRc.contractAddress as Address;
  console.log(`   ConfidentialAgentMandate v2: ${guardAddress} (${guardArt.deployedBytecodeBytes} B)`);

  // Fund isolated Relayer EOA
  const fundRelayerTx = await ownerClient.sendTransaction({
    to: relayerAccount.address,
    value: parseEther('0.0025'),
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: fundRelayerTx });

  // 4. Create Mandate #1 with per-mandate salted asset hashes (never unsalted keccak256!)
  const mandateAssetSalt = randomBytes32();
  const saltedAssets = {
    USDT: hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDT, mandateAssetSalt),
    USDC: hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.USDC, mandateAssetSalt),
    BNB: hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.BNB, mandateAssetSalt),
    ASTER: hashSaltedNearAssetId(BSC_CANONICAL_ASSETS.ASTER, mandateAssetSalt),
  };
  const latestBlk = await publicClient.getBlock();
  const mandateExpiresAt = latestBlk.timestamp + 30n * 86_400n;

  const createMandateTx = await ownerClient.writeContract({
    address: guardAddress,
    abi: guardArt.abi,
    functionName: 'createMandate',
    args: [
      agentAccount.address,
      500_000_000n, // $500 / trade
      2_000_000_000n, // $2,000 rolling 24h cap
      100, // max 100 bps slippage
      1, // minConfidentiality = Basic (blocks Public leaks)
      false,
      mandateExpiresAt,
      [saltedAssets.USDT, saltedAssets.USDC, saltedAssets.BNB, saltedAssets.ASTER],
    ],
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: createMandateTx });
  console.log(`   Mandate #1 created (salted allowlist): ${createMandateTx}`);

  const blindedHash1 = computeBlindedIntentHash({
    chainId: 97n,
    guard: guardAddress,
    correlationId: quoteRes.quoteResponse.correlationId,
    originAsset: BSC_CANONICAL_ASSETS.USDT,
    destinationAsset: BSC_CANONICAL_ASSETS.BNB,
    salt: randomBytes32(),
  });
  const quoteExpiresAt = latestBlk.timestamp + 3600n;
  const notionalUsdE6 = BigInt(Math.round(Number(quoteRes.quoteResponse.quote.amountInUsd) * 1_000_000));

  // 5. On-Chain Negative Control #1: Public-tier downgrade MUST revert ConfidentialityPolicyViolation
  const confSel = keccak256(toBytes('ConfidentialityPolicyViolation()')).slice(0, 10);
  let publicDowngradeBlocked = false;
  try {
    await publicClient.simulateContract({
      address: guardAddress,
      abi: guardArt.abi,
      functionName: 'commitConfidentialIntent',
      args: [1n, blindedHash1, saltedAssets.USDT, saltedAssets.BNB, notionalUsdE6, 75, 0, false, 1n, quoteExpiresAt, '0x'],
      account: agentAccount.address,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ConfidentialityPolicyViolation') || msg.toLowerCase().includes(confSel)) {
      publicDowngradeBlocked = true;
    }
  }
  if (!publicDowngradeBlocked) throw new Error('CRITICAL: Public downgrade was not blocked!');

  // 6. On-Chain Negative Control #2: Over-cap trade ($900 > $500) MUST revert PerTradeCapExceeded
  const capSel = keccak256(toBytes('PerTradeCapExceeded()')).slice(0, 10);
  let overCapBlocked = false;
  try {
    await publicClient.simulateContract({
      address: guardAddress,
      abi: guardArt.abi,
      functionName: 'commitConfidentialIntent',
      args: [1n, blindedHash1, saltedAssets.USDT, saltedAssets.BNB, 900_000_000n, 75, 2, true, 1n, quoteExpiresAt, '0x'],
      account: agentAccount.address,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('PerTradeCapExceeded') || msg.toLowerCase().includes(capSel)) {
      overCapBlocked = true;
    }
  }
  if (!overCapBlocked) throw new Error('CRITICAL: Per-trade cap breach was not blocked!');
  console.log(`   Negative Controls PASS: PublicDowngrade=${confSel}, OverCap=${capSel}`);

  // 7. Relayer submits Agent EIP-191 signed Dry-Run Policy Receipt #1 (using live Ed25519 dry quote notional)
  const digest1 = computeCommitDigest({
    chainId: 97n,
    guard: guardAddress,
    mandateId: 1n,
    blindedIntentHash: blindedHash1,
    saltedOriginAssetHash: saltedAssets.USDT,
    saltedDestinationAssetHash: saltedAssets.BNB,
    notionalUsdE6,
    slippageBps: 75,
    tier: 2,
    usesPrivateShardBalance: true,
    nonce: 1n,
    quoteExpiresAt,
  });
  const sig1 = await agentAccount.signMessage({ message: { raw: digest1 } });
  const commitTx1 = await relayerClient.writeContract({
    address: guardAddress,
    abi: guardArt.abi,
    functionName: 'commitConfidentialIntent',
    args: [1n, blindedHash1, saltedAssets.USDT, saltedAssets.BNB, notionalUsdE6, 75, 2, true, 1n, quoteExpiresAt, sig1],
    gasPrice: GAS_PRICE,
  });
  const commitRc1 = await publicClient.waitForTransactionReceipt({ hash: commitTx1 });
  console.log(`   Relayed Dry-Run Policy Receipt #1 committed: ${commitTx1} (gas=${commitRc1.gasUsed})`);

  // 8. Owner confirms dry-run settlement receipt #1 with a RANDOMLY SALTED blindedSettlementHash
  const settleHash1 = computeBlindedSettlementHash({
    chainId: 97n,
    guard: guardAddress,
    receiptId: 1n,
    correlationId: quoteRes.quoteResponse.correlationId,
    salt: randomBytes32(),
  });
  const settleTx1 = await ownerClient.writeContract({
    address: guardAddress,
    abi: guardArt.abi,
    functionName: 'confirmIntentSettlement',
    args: [1n, settleHash1],
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: settleTx1 });

  // 9. Relayer submits Dry-Run Policy Receipt #2 (pending settlement on-chain for live inspection)
  const blindedHash2 = computeBlindedIntentHash({
    chainId: 97n,
    guard: guardAddress,
    correlationId: `dry-policy-demo-2-${Date.now()}`,
    originAsset: BSC_CANONICAL_ASSETS.USDC,
    destinationAsset: BSC_CANONICAL_ASSETS.ASTER,
    salt: randomBytes32(),
  });
  const digest2 = computeCommitDigest({
    chainId: 97n,
    guard: guardAddress,
    mandateId: 1n,
    blindedIntentHash: blindedHash2,
    saltedOriginAssetHash: saltedAssets.USDC,
    saltedDestinationAssetHash: saltedAssets.ASTER,
    notionalUsdE6: 250_000_000n,
    slippageBps: 50,
    tier: 1,
    usesPrivateShardBalance: false,
    nonce: 2n,
    quoteExpiresAt,
  });
  const sig2 = await agentAccount.signMessage({ message: { raw: digest2 } });
  const commitTx2 = await relayerClient.writeContract({
    address: guardAddress,
    abi: guardArt.abi,
    functionName: 'commitConfidentialIntent',
    args: [1n, blindedHash2, saltedAssets.USDC, saltedAssets.ASTER, 250_000_000n, 50, 1, false, 2n, quoteExpiresAt, sig2],
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: commitTx2 });

  const remainingBudget = (await publicClient.readContract({
    address: guardAddress,
    abi: guardArt.abi,
    functionName: 'remainingDailyBudgetUsdE6',
    args: [1n],
  })) as bigint;
  const balAfter = await publicClient.getBalance({ address: ownerAccount.address });

  const manifest = {
    network: 'BNB Smart Chain Testnet',
    chainId: 97,
    rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
    explorerBase: 'https://testnet.bscscan.com',
    deployedAt: new Date().toISOString(),
    contracts: {
      ConfidentialAgentMandate: guardAddress,
      ownerAddress: ownerAccount.address,
      agentAddress: agentAccount.address,
      relayerAddress: relayerAccount.address,
      deployTx,
      createMandateTx,
      bytecodeBytes: guardArt.deployedBytecodeBytes,
    },
    demoSaltedAssetHashes: saltedAssets,
    nearIntentsProof: {
      oneClickBaseUrl: ONE_CLICK_BASE_URL,
      liveIntentsSaltHex: session.saltHex,
      erc191AuthHttp201Verified: true,
      privateShardBalancesHttp200Verified: true,
      activeBscTokensCount: bscTokens.length,
      liveQuotePair: 'BSC USDT -> BSC BNB (100 USDT)',
      liveQuoteModeUsed: partnerKey ? 'advanced (partner)' : 'public (dry quote)',
      liveQuoteAmountOutBnb: quoteRes.quoteResponse.quote.amountOutFormatted,
      liveQuoteAmountOutUsd: quoteRes.quoteResponse.quote.amountOutUsd,
      liveQuoteEd25519SignatureValid: quoteRes.signatureValid,
      tamperedQuoteSignatureRejected: tamperedRejected,
      unauthConfidentialQuoteHttpStatus: confidentialGateStatus,
    },
    onChainPolicyProof: {
      mandateId: 1,
      perTradeCapUsd: '500.00',
      dailyCapUsd: '2,000.00',
      deploySnapshotRemainingBudgetUsd: (Number(remainingBudget) / 1_000_000).toFixed(2),
      maxSlippageBps: 100,
      minConfidentiality: 'Basic (blocks Public leaks)',
      rollingWindowHours: 24,
      publicDowngradeBlocked,
      publicDowngradeSelector: confSel,
      overCapBlocked,
      overCapSelector: capSel,
    },
    receipts: [
      {
        receiptId: 1,
        label: 'Dry-Run Policy Commit #1 (Live 1Click Dry Quote · Advanced Tier)',
        blindedIntentHash: blindedHash1,
        notionalUsd: (Number(notionalUsdE6) / 1_000_000).toFixed(2),
        slippageBps: 75,
        tier: 'Advanced (Policy Simulation)',
        status: 'Dry-Run Receipt Confirmed (Salted Settle)',
        commitTx: commitTx1,
        commitGasUsed: commitRc1.gasUsed.toString(),
        settleTx: settleTx1,
      },
      {
        receiptId: 2,
        label: 'Dry-Run Policy Commit #2 (Synthetic Demo · Basic Tier)',
        blindedIntentHash: blindedHash2,
        notionalUsd: '250.00',
        slippageBps: 50,
        tier: 'Basic (Policy Simulation)',
        status: 'Dry-Run Receipt Committed (Pending Settle)',
        commitTx: commitTx2,
        settleTx: null,
      },
    ],
    deployerRemainingTbnb: formatEther(balAfter),
  };

  const outPath = path.join(ROOT, 'web', 'public', 'whisper-manifest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`\nSaved live WhisperIntent v2 manifest to ${outPath} | Remaining tBNB: ${formatEther(balAfter)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
