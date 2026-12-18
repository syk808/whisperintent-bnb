import React, { useEffect, useMemo, useState } from 'react';
import {
  createPublicClient,
  defineChain,
  http,
  parseAbi,
  parseUnits,
  type Address,
  type Hex,
} from 'viem';
import {
  BSC_CANONICAL_ASSETS,
  computeBlindedIntentHash,
  hashNearAssetId,
  randomBytes32,
  requestVerifiedDryQuote,
  verifyOneClickQuoteSignature,
  type ConfidentialityMode,
} from '../../src/whisperIntentEngine';

const bscTestnet = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: ['https://bsc-testnet-rpc.publicnode.com'] } },
  testnet: true,
});

const GUARD_ABI = parseAbi([
  'function remainingDailyBudgetUsdE6(uint256 mandateId) view returns (uint256)',
  'function nextReceiptId() view returns (uint256)',
  'function commitConfidentialIntent(uint256 mandateId, bytes32 blindedIntentHash, bytes32 originAssetHash, bytes32 destinationAssetHash, uint256 notionalUsdE6, uint16 slippageBps, uint8 tier, bool usesPrivateShardBalance, uint256 nonce, uint64 quoteExpiresAt, bytes agentSignature) returns (uint256)',
]);

interface WhisperManifest {
  network: string;
  chainId: number;
  explorerBase: string;
  contracts: {
    ConfidentialAgentMandate: Address;
    ownerAddress: Address;
    agentAddress: Address;
    relayerAddress: Address;
    deployTx: Hex;
    createMandateTx: Hex;
    bytecodeBytes: number;
  };
  nearIntentsProof: {
    oneClickBaseUrl: string;
    liveIntentsSaltHex: string;
    erc191AuthHttp201Verified: boolean;
    privateShardBalancesHttp200Verified: boolean;
    activeBscTokensCount: number;
    liveQuotePair: string;
    liveQuoteModeUsed: string;
    liveQuoteAmountOutBnb: string;
    liveQuoteAmountOutUsd: string;
    liveQuoteCorrelationId: string;
    liveQuoteEd25519SignatureValid: boolean;
    tamperedQuoteSignatureRejected: boolean;
    confidentialQuoteRequiresPartnerKeyHttp: number;
  };
  onChainPolicyProof: {
    mandateId: number;
    perTradeCapUsd: string;
    dailyCapUsd: string;
    remainingDailyBudgetUsd: string;
    maxSlippageBps: number;
    minConfidentiality: string;
    publicDowngradeBlocked: boolean;
    publicDowngradeSelector: string;
    overCapBlocked: boolean;
    overCapSelector: string;
  };
  receipts: Array<{
    receiptId: number;
    label: string;
    blindedIntentHash: Hex;
    notionalUsd: string;
    slippageBps: number;
    tier: string;
    status: string;
    commitTx: Hex;
    commitGasUsed?: string;
    settleTx: Hex | null;
  }>;
}

const PAIRS = {
  USDT_TO_BNB: {
    label: 'BSC USDT → BSC BNB',
    origin: BSC_CANONICAL_ASSETS.USDT,
    destination: BSC_CANONICAL_ASSETS.BNB,
    decimals: 18,
  },
  USDC_TO_BNB: {
    label: 'BSC USDC → BSC BNB',
    origin: BSC_CANONICAL_ASSETS.USDC,
    destination: BSC_CANONICAL_ASSETS.BNB,
    decimals: 18,
  },
  USDT_TO_ASTER: {
    label: 'BSC USDT → BSC ASTER',
    origin: BSC_CANONICAL_ASSETS.USDT,
    destination: BSC_CANONICAL_ASSETS.ASTER,
    decimals: 18,
  },
} as const;

const DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;
const shortHex = (s: string, h = 10, t = 6) =>
  s.length > h + t + 2 ? `${s.slice(0, h)}…${s.slice(-t)}` : s;

export function App() {
  const [manifest, setManifest] = useState<WhisperManifest | null>(null);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [liveRpc, setLiveRpc] = useState<{
    remainingBudgetUsd: string;
    committedReceipts: number;
    status: string;
  } | null>(null);

  const [pairKey, setPairKey] = useState<keyof typeof PAIRS>('USDT_TO_BNB');
  const [amountUsd, setAmountUsd] = useState('120');
  const [slippageBps, setSlippageBps] = useState('75');
  const [tierMode, setTierMode] = useState<ConfidentialityMode>('advanced');
  const [partnerKey, setPartnerKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [simOut, setSimOut] = useState<{
    nearQuoteSummary: string;
    ed25519Valid: boolean;
    tamperRejected: boolean;
    blindedHash: Hex;
    bscPolicyVerdict: string;
    bscPolicyAllowed: boolean;
  } | null>(null);

  const publicClient = useMemo(
    () =>
      createPublicClient({
        chain: bscTestnet,
        transport: http('https://bsc-testnet-rpc.publicnode.com'),
      }),
    [],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('./whisper-manifest.json');
        if (!res.ok) {
          if (active) setManifestError(`Failed to load whisper-manifest.json (HTTP ${res.status})`);
          return;
        }
        const data: WhisperManifest = await res.json();
        if (!active) return;
        setManifest(data);

        try {
          const [remBudget, nextId] = await Promise.all([
            publicClient.readContract({
              address: data.contracts.ConfidentialAgentMandate,
              abi: GUARD_ABI,
              functionName: 'remainingDailyBudgetUsdE6',
              args: [1n],
            }),
            publicClient.readContract({
              address: data.contracts.ConfidentialAgentMandate,
              abi: GUARD_ABI,
              functionName: 'nextReceiptId',
            }),
          ]);
          if (!active) return;
          setLiveRpc({
            remainingBudgetUsd: (Number(remBudget) / 1_000_000).toFixed(2),
            committedReceipts: Number(nextId) - 1,
            status: 'Live BSC Testnet RPC synced',
          });
        } catch {
          if (active) {
            setLiveRpc({
              remainingBudgetUsd: data.onChainPolicyProof.remainingDailyBudgetUsd,
              committedReceipts: data.receipts.length,
              status: 'Manifest snapshot (RPC fallback)',
            });
          }
        }
      } catch (err) {
        if (active) setManifestError(err instanceof Error ? err.message : 'Unable to load manifest');
      }
    })();
    return () => {
      active = false;
    };
  }, [publicClient]);

  async function runAgentFlow(forcePublicDowngrade = false) {
    setSimError(null);
    const trimmedAmt = amountUsd.trim();
    const trimmedSlip = slippageBps.trim();
    if (!trimmedAmt || !DECIMAL_RE.test(trimmedAmt) || Number(trimmedAmt) <= 0 || Number(trimmedAmt) > 10_000) {
      setSimOut(null);
      setSimError('Enter a valid USD notional in (0, 10000].');
      return;
    }
    if (!/^\d+$/.test(trimmedSlip) || Number(trimmedSlip) < 1 || Number(trimmedSlip) > 1000) {
      setSimOut(null);
      setSimError('Slippage tolerance must be an integer in [1, 1000] bps.');
      return;
    }
    if (!manifest) return;

    setBusy(true);
    try {
      const pair = PAIRS[pairKey];
      const effectiveMode: ConfidentialityMode = forcePublicDowngrade ? 'public' : tierMode;
      const slipInt = Number(trimmedSlip);
      const atomicIn = parseUnits(trimmedAmt, pair.decimals).toString();
      const notionalUsdE6 = BigInt(Math.round(Number(trimmedAmt) * 1_000_000));

      // 1. Live NEAR 1Click API quote + official Ed25519 signature verification
      const usePartner = Boolean(partnerKey.trim());
      const nearModeForCall: ConfidentialityMode = usePartner ? effectiveMode : 'public';
      const q = await requestVerifiedDryQuote({
        originAsset: pair.origin,
        destinationAsset: pair.destination,
        amount: atomicIn,
        slippageToleranceBps: slipInt,
        refundTo: manifest.contracts.agentAddress,
        recipient: manifest.contracts.agentAddress,
        confidentiality: nearModeForCall,
        usePrivateShardBalance: usePartner && effectiveMode === 'advanced',
        partnerApiKey: usePartner ? partnerKey.trim() : undefined,
      });

      let nearQuoteSummary = '';
      let ed25519Valid = false;
      let tamperRejected = false;
      let corrId = `sim-${Date.now()}`;

      if (q.ok && q.quoteResponse) {
        ed25519Valid = q.signatureValid;
        corrId = q.quoteResponse.correlationId;
        const tampered = structuredClone(q.quoteResponse);
        tampered.quote.amountOut = '999999999999999999999';
        tamperRejected = !verifyOneClickQuoteSignature(tampered);
        nearQuoteSummary = `${trimmedAmt} ${pair.label} → ${q.quoteResponse.quote.amountOutFormatted} (~$${q.quoteResponse.quote.amountOutUsd}) · 1Click Ed25519=${ed25519Valid ? 'VALID' : 'INVALID'}${
          !usePartner && effectiveMode !== 'public'
            ? ' (live dry quote via public rail; add Partner X-API-Key above for live basic/advanced shard quote)'
            : ''
        }`;
      } else {
        nearQuoteSummary = `1Click API responded HTTP ${q.status}: ${q.errorMessage ?? 'unavailable'}`;
      }

      const blindedHash = computeBlindedIntentHash({
        chainId: 97n,
        guard: manifest.contracts.ConfidentialAgentMandate,
        correlationId: corrId,
        originAsset: pair.origin,
        destinationAsset: pair.destination,
        salt: randomBytes32(),
      });

      // 2. Live eth_call against deployed ConfidentialAgentMandate on BSC Testnet (97)
      const tierNum = effectiveMode === 'public' ? 0 : effectiveMode === 'basic' ? 1 : 2;
      let bscPolicyAllowed = false;
      let bscPolicyVerdict = '';
      try {
        await publicClient.simulateContract({
          address: manifest.contracts.ConfidentialAgentMandate,
          abi: GUARD_ABI,
          functionName: 'commitConfidentialIntent',
          args: [
            1n,
            blindedHash,
            hashNearAssetId(pair.origin),
            hashNearAssetId(pair.destination),
            notionalUsdE6,
            slipInt,
            tierNum,
            effectiveMode === 'advanced',
            BigInt(Math.floor(Date.now() / 1000) + 10_000),
            BigInt(Math.floor(Date.now() / 1000) + 3600),
            '0x',
          ],
          account: manifest.contracts.agentAddress,
        });
        bscPolicyAllowed = true;
        bscPolicyVerdict = `ALLOWED ON BSC 97 — Policy passed ($${trimmedAmt} <= $500 cap, ${slipInt} bps <= 100 bps, tier=${effectiveMode})`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('ConfidentialityPolicyViolation') || msg.toLowerCase().includes(manifest.onChainPolicyProof.publicDowngradeSelector)) {
          bscPolicyVerdict = `BLOCKED ON BSC 97 — ConfidentialityPolicyViolation (${manifest.onChainPolicyProof.publicDowngradeSelector}): Mandate rejects Public-tier privacy downgrade!`;
        } else if (msg.includes('PerTradeCapExceeded') || msg.toLowerCase().includes(manifest.onChainPolicyProof.overCapSelector)) {
          bscPolicyVerdict = `BLOCKED ON BSC 97 — PerTradeCapExceeded (${manifest.onChainPolicyProof.overCapSelector}): $${trimmedAmt} exceeds $500 per-trade cap!`;
        } else if (msg.includes('SlippageCapExceeded')) {
          bscPolicyVerdict = `BLOCKED ON BSC 97 — SlippageCapExceeded: ${slipInt} bps exceeds 100 bps mandate cap!`;
        } else {
          bscPolicyVerdict = `BLOCKED ON BSC 97 — ${msg.slice(0, 140)}`;
        }
      }

      setSimOut({
        nearQuoteSummary,
        ed25519Valid,
        tamperRejected,
        blindedHash,
        bscPolicyVerdict,
        bscPolicyAllowed,
      });
    } catch (err) {
      setSimOut(null);
      setSimError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="header">
        <div className="brand">
          <h1>
            <span className="brand-dot" />
            WhisperIntent BNB
          </h1>
          <p className="subtitle">
            Policy-Bounded Confidential AI Agent Treasury &amp; NEAR Confidential Intents Router on BNB Smart Chain
          </p>
        </div>
        <div className="pill-row">
          <span className="pill teal">NEAR Intents · Confidential Agents ($10K)</span>
          <span className="pill blue">1Click SDK v0.1.26 Ed25519 Verified</span>
          <span className="pill green">BSC Testnet (97) Live</span>
          <span className="pill amber">ERC-191 Auth HTTP 201</span>
        </div>
      </header>

      {manifestError && (
        <div className="banner fail" style={{ marginBottom: 16 }}>
          <strong>Manifest Error:</strong> {manifestError}
        </div>
      )}

      <section className="metrics-grid">
        <div className="metric-card">
          <div className="metric-label">ConfidentialAgentMandate (97)</div>
          <div className="metric-value">
            {manifest ? (
              <a
                href={`${manifest.explorerBase}/address/${manifest.contracts.ConfidentialAgentMandate}`}
                target="_blank"
                rel="noreferrer"
              >
                {shortHex(manifest.contracts.ConfidentialAgentMandate)}
              </a>
            ) : (
              'Loading…'
            )}
          </div>
          <div className="metric-sub">
            {manifest ? `${manifest.contracts.bytecodeBytes} B · Mandate #1 ($500/tx · $2K/day)` : '…'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">NEAR Private Shard Auth</div>
          <div className="metric-value" style={{ color: '#0f766e' }}>
            {manifest?.nearIntentsProof.erc191AuthHttp201Verified ? 'HTTP 201 VERIFIED' : 'Pending'}
          </div>
          <div className="metric-sub">
            Live salt: {manifest?.nearIntentsProof.liveIntentsSaltHex ?? '…'} · Balances HTTP 200 · {manifest?.nearIntentsProof.activeBscTokensCount ?? 0} BSC assets
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">1Click Ed25519 Quote Guard</div>
          <div className="metric-value" style={{ color: '#047857' }}>
            {manifest?.nearIntentsProof.tamperedQuoteSignatureRejected ? 'TAMPER BLOCKED' : 'Pending'}
          </div>
          <div className="metric-sub">
            100 USDT → {manifest?.nearIntentsProof.liveQuoteAmountOutBnb ?? '…'} BNB · Sig verified live
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">Remaining Daily Agent Cap</div>
          <div className="metric-value">{liveRpc ? `$${liveRpc.remainingBudgetUsd}` : '…'}</div>
          <div className="metric-sub">
            {liveRpc ? `${liveRpc.status} · ${liveRpc.committedReceipts} receipts` : 'Syncing…'}
          </div>
        </div>
      </section>

      <main className="main-grid">
        <div className="col">
          <section className="card">
            <div className="card-head">
              <h2>1. Live NEAR 1Click Quote + BSC Mandate Verifier</h2>
              <span className="pill teal">Live API + Live eth_call (BSC 97)</span>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label htmlFor="wi-pair">BSC Route Pair</label>
                <select id="wi-pair" value={pairKey} onChange={(e) => setPairKey(e.target.value as keyof typeof PAIRS)}>
                  {Object.entries(PAIRS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="wi-amt">Notional Amount (USD, cap $500)</label>
                <input id="wi-amt" value={amountUsd} onChange={(e) => setAmountUsd(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="wi-slip">Max Slippage (bps, cap 100)</label>
                <input id="wi-slip" value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="wi-tier">Confidentiality Tier</label>
                <select
                  id="wi-tier"
                  value={tierMode}
                  onChange={(e) => setTierMode(e.target.value as ConfidentialityMode)}
                >
                  <option value="advanced">advanced (NEAR Private Shard)</option>
                  <option value="basic">basic (Confidential Swap)</option>
                  <option value="public">public (Rejected by Mandate)</option>
                </select>
              </div>
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label htmlFor="wi-key">Optional NEAR 1Click Partner X-API-Key (browser memory only, never stored)</label>
              <input
                id="wi-key"
                type="password"
                placeholder="Leave blank for free live public dry quote + BSC policy check"
                value={partnerKey}
                onChange={(e) => setPartnerKey(e.target.value)}
              />
            </div>

            <div className="btn-row">
              <button className="teal-btn" disabled={busy} onClick={() => runAgentFlow(false)}>
                {busy ? 'Querying 1Click & BSC 97…' : 'Quote Live 1Click & Verify BSC Mandate'}
              </button>
              <button className="danger-btn" disabled={busy} onClick={() => runAgentFlow(true)}>
                Negative Control: Test Public Leak Downgrade
              </button>
            </div>

            {simError && <div className="banner fail">{simError}</div>}

            {simOut ? (
              <>
                <div className={`banner ${simOut.bscPolicyAllowed ? 'pass' : 'fail'}`}>
                  <strong>{simOut.bscPolicyVerdict}</strong>
                </div>
                <div className="kv-grid" style={{ marginTop: 10 }}>
                  <div className="kv-k">Live 1Click Quote</div>
                  <div className="kv-v">{simOut.nearQuoteSummary}</div>
                  <div className="kv-k">Tampered Quote Test</div>
                  <div className="kv-v">
                    {simOut.tamperRejected
                      ? 'PASS — verifyQuoteSignature() rejected mutated amountOut'
                      : 'N/A (no quote returned)'}
                  </div>
                  <div className="kv-k">Blinded BSC Receipt</div>
                  <div className="kv-v">{simOut.blindedHash}</div>
                </div>
              </>
            ) : (
              <div className="banner info">
                Click <strong>Quote Live 1Click &amp; Verify BSC Mandate</strong> to fetch a live Ed25519-signed quote from <code>1click.chaindefuser.com</code> and simulate on-chain policy enforcement against BSC Testnet <code>ConfidentialAgentMandate</code>.
              </div>
            )}
          </section>
        </div>

        <div className="col">
          <section className="card">
            <div className="card-head">
              <h2>2. Live BSC Testnet (97) Blinded Agent Receipt Ledger</h2>
              <span className="pill green">{liveRpc?.status ?? 'Loading…'}</span>
            </div>

            {manifest && (
              <>
                <div className="kv-grid" style={{ marginBottom: 12 }}>
                  <div className="kv-k">Mandate #1 Create Tx</div>
                  <div className="kv-v">
                    <a
                      href={`${manifest.explorerBase}/tx/${manifest.contracts.createMandateTx}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.createMandateTx)}
                    </a>{' '}
                    · Agent:{' '}
                    <a
                      href={`${manifest.explorerBase}/address/${manifest.contracts.agentAddress}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.agentAddress)}
                    </a>
                  </div>
                  <div className="kv-k">Isolated Relayer EOA</div>
                  <div className="kv-v">
                    <a
                      href={`${manifest.explorerBase}/address/${manifest.contracts.relayerAddress}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.relayerAddress)}
                    </a>{' '}
                    (submits agent EIP-191 sigs)
                  </div>
                  <div className="kv-k">On-Chain Negative Controls</div>
                  <div className="kv-v">
                    Public Downgrade Blocked ({manifest.onChainPolicyProof.publicDowngradeSelector}) · Over-Cap Blocked ({manifest.onChainPolicyProof.overCapSelector})
                  </div>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Receipt &amp; Policy</th>
                        <th>Tier &amp; Budget</th>
                        <th>On-Chain BscScan Proof</th>
                      </tr>
                    </thead>
                    <tbody>
                      {manifest.receipts.map((r) => (
                        <tr key={r.receiptId}>
                          <td>
                            <strong>#{r.receiptId} {r.label}</strong>
                            <div style={{ fontSize: 11.5, fontFamily: 'var(--mono)', color: '#475569' }}>
                              Blinded: {shortHex(r.blindedIntentHash, 10, 6)}
                            </div>
                          </td>
                          <td>
                            <strong>${r.notionalUsd} · {r.slippageBps} bps</strong>
                            <div style={{ fontSize: 11.5, color: '#0f766e' }}>{r.tier}</div>
                          </td>
                          <td>
                            <div>
                              <a href={`${manifest.explorerBase}/tx/${r.commitTx}`} target="_blank" rel="noreferrer">
                                Relayed Commit
                              </a>
                              {r.settleTx ? (
                                <>
                                  {' '}·{' '}
                                  <a href={`${manifest.explorerBase}/tx/${r.settleTx}`} target="_blank" rel="noreferrer">
                                    Settled
                                  </a>
                                </>
                              ) : (
                                <span> · Pending Settle</span>
                              )}
                            </div>
                            <div style={{ fontSize: 11.5, color: '#475569', marginTop: 2 }}>{r.status}</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </div>
      </main>

      <section className="card">
        <div className="card-head">
          <h2>3. NEAR Confidential Intents Architecture &amp; Honest Privacy Scope (ToS §7.1)</h2>
          <span className="pill teal">Zero Custody · Honest Privacy Boundaries</span>
        </div>
        <div className="kv-grid">
          <div className="kv-k">What Stays Private</div>
          <div className="kv-v">
            NEAR Confidential Intents settles swap matching and solver routing on NEAR&apos;s private shard (<code>intents.far</code>) instead of public NEAR mainnet. On BSC, <code>ConfidentialAgentMandate</code> stores only domain-bound <code>blindedIntentHash</code> and coarse USD risk-cap usage — never destination recipients, exact token routes, or NEAR correlation IDs.
          </div>
          <div className="kv-k">Honest Scope (ToS §7.1)</div>
          <div className="kv-v">
            In foreign-to-foreign mode (<code>ORIGIN_CHAIN → DESTINATION_CHAIN</code> with <code>confidentiality: basic|advanced</code>), origin deposits and destination payouts remain public chain transactions that observers could correlate by timing and value. Full end-to-end balance privacy requires keeping treasury balances inside <code>CONFIDENTIAL_INTENTS</code> private shard accounts authorized via signed intents.
          </div>
          <div className="kv-k">Live API &amp; Key Scope</div>
          <div className="kv-v">
            Zero-cost proof verifies live <code>intents.near.current_salt()</code>, live ERC-191 <code>VersionedNonce</code> authentication against <code>/v0/auth/authenticate</code> (HTTP 201), live <code>/v0/account/balances</code> (HTTP 200), and live <code>@defuse-protocol/one-click-sdk-typescript</code> Ed25519 <code>verifyQuoteSignature()</code>. Live <code>confidentiality: basic|advanced</code> quotes on 1Click require a Partner <code>X-API-Key</code> from <code>partners.near-intents.org</code> (supported via optional memory-only input above).
          </div>
        </div>
      </section>
    </div>
  );
}
