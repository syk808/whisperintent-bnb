// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

/// @title ConfidentialAgentMandate
/// @notice Non-custodial on-chain policy guardian & blinded audit ledger for AI agents
///         coordinating cross-chain swaps via NEAR Confidential Intents on BNB Smart Chain.
///
///         Security & Privacy Architecture:
///         1. Bounded Agent Policy: Owners define strict per-trade USD cap, true rolling 24h
///            hourly-window cap (eliminating UTC-midnight 2x bursts), max slippage bps,
///            off-chain-salted NEAR asset allowlist hashes, mandatory minimum confidentiality
///            tier (Basic / Advanced), and instant kill-switch (`revokeMandate`) that locks
///            the agent out of both new commits and settlement confirmations.
///         2. Minimal On-Chain Storage: Contract storage and events retain only salted allowlist
///            hashes, domain-bound `blindedIntentHash`, `blindedSettlementHash`, tier flags, and
///            rolling 24h hourly budget counters — never plaintext token pairs, destination
///            recipients, or NEAR correlation IDs. Calldata carries policy-checked USD notional
///            and slippage values for trustless EVM verification.
///         3. Trust Boundary: Because this contract is non-custodial and does not verify NEAR
///            Ed25519 solver quotes on-chain, production deployments pair it with a verifying
///            co-signer / relayer that confirms the live 1Click Ed25519 quote matches the signed
///            BSC commit parameters before funding the NEAR deposit address.
contract ConfidentialAgentMandate {
    enum ConfidentialityTier {
        Public,
        Basic,
        Advanced
    }

    struct Mandate {
        address owner;
        address agent;
        uint256 maxNotionalPerTradeUsdE6;
        uint256 dailyCapUsdE6;
        uint16 maxSlippageBps;
        ConfidentialityTier minConfidentiality;
        bool requirePrivateShardBalance;
        uint64 expiresAt;
        bool revoked;
    }

    struct IntentReceipt {
        uint256 mandateId;
        bytes32 blindedIntentHash;
        ConfidentialityTier tier;
        bool usesPrivateShardBalance;
        uint64 committedAt;
        bool settled;
        bytes32 blindedSettlementHash;
    }

    uint16 public constant MAX_SLIPPAGE_CAP_BPS = 1000; // 10% hard protocol ceiling
    uint256 public constant MAX_INITIAL_ASSETS = 32;
    uint256 private constant SECP256K1_HALF_N =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 public nextMandateId = 1;
    uint256 public nextReceiptId = 1;

    mapping(uint256 => Mandate) public mandates;
    mapping(uint256 => mapping(bytes32 => bool)) public allowedAssetHashes;
    mapping(uint256 => mapping(uint256 => uint256)) public hourlySpentUsdE6;
    mapping(uint256 => mapping(uint256 => bool)) public usedNonces;
    mapping(uint256 => IntentReceipt) public receipts;

    event MandateCreated(
        uint256 indexed mandateId,
        address indexed owner,
        address indexed agent,
        uint256 maxNotionalPerTradeUsdE6,
        uint256 dailyCapUsdE6,
        uint16 maxSlippageBps,
        ConfidentialityTier minConfidentiality,
        bool requirePrivateShardBalance,
        uint64 expiresAt
    );
    event MandateRevoked(uint256 indexed mandateId, address indexed owner);
    event AssetAllowlistUpdated(uint256 indexed mandateId, bytes32 indexed saltedAssetHash, bool allowed);
    event ConfidentialIntentCommitted(
        uint256 indexed receiptId,
        uint256 indexed mandateId,
        bytes32 indexed blindedIntentHash,
        ConfidentialityTier tier,
        bool usesPrivateShardBalance,
        address submitter
    );
    event ConfidentialIntentSettled(
        uint256 indexed receiptId,
        uint256 indexed mandateId,
        bytes32 blindedSettlementHash
    );

    error InvalidConfig();
    error MandateNotFound();
    error OnlyOwner();
    error UnauthorizedAgent();
    error MandateAlreadyRevoked();
    error MandateOrQuoteExpired();
    error ConfidentialityPolicyViolation();
    error PrivateShardRequired();
    error AssetNotAllowlisted();
    error PerTradeCapExceeded();
    error DailyCapExceeded();
    error SlippageCapExceeded();
    error NonceAlreadyUsed();
    error InvalidSignature();
    error ReceiptNotFound();
    error AlreadySettled();

    function createMandate(
        address agent,
        uint256 maxNotionalPerTradeUsdE6,
        uint256 dailyCapUsdE6,
        uint16 maxSlippageBps,
        ConfidentialityTier minConfidentiality,
        bool requirePrivateShardBalance,
        uint64 expiresAt,
        bytes32[] calldata saltedInitialAssetHashes
    ) external returns (uint256 mandateId) {
        if (
            agent == address(0) ||
            agent == msg.sender ||
            maxNotionalPerTradeUsdE6 == 0 ||
            dailyCapUsdE6 < maxNotionalPerTradeUsdE6 ||
            maxSlippageBps == 0 ||
            maxSlippageBps > MAX_SLIPPAGE_CAP_BPS ||
            expiresAt <= uint64(block.timestamp) ||
            saltedInitialAssetHashes.length < 2 ||
            saltedInitialAssetHashes.length > MAX_INITIAL_ASSETS
        ) {
            revert InvalidConfig();
        }

        mandateId = nextMandateId++;
        uint256 uniqueCount = 0;
        for (uint256 i = 0; i < saltedInitialAssetHashes.length; i++) {
            bytes32 h = saltedInitialAssetHashes[i];
            if (h == bytes32(0)) revert InvalidConfig();
            if (!allowedAssetHashes[mandateId][h]) {
                allowedAssetHashes[mandateId][h] = true;
                uniqueCount += 1;
                emit AssetAllowlistUpdated(mandateId, h, true);
            }
        }
        if (uniqueCount < 2) revert InvalidConfig();

        mandates[mandateId] = Mandate({
            owner: msg.sender,
            agent: agent,
            maxNotionalPerTradeUsdE6: maxNotionalPerTradeUsdE6,
            dailyCapUsdE6: dailyCapUsdE6,
            maxSlippageBps: maxSlippageBps,
            minConfidentiality: minConfidentiality,
            requirePrivateShardBalance: requirePrivateShardBalance,
            expiresAt: expiresAt,
            revoked: false
        });

        emit MandateCreated(
            mandateId,
            msg.sender,
            agent,
            maxNotionalPerTradeUsdE6,
            dailyCapUsdE6,
            maxSlippageBps,
            minConfidentiality,
            requirePrivateShardBalance,
            expiresAt
        );
    }

    function setAssetAllowlist(uint256 mandateId, bytes32 saltedAssetHash, bool allowed) external {
        Mandate storage m = mandates[mandateId];
        if (m.owner == address(0)) revert MandateNotFound();
        if (msg.sender != m.owner) revert OnlyOwner();
        if (m.revoked) revert MandateAlreadyRevoked();
        if (block.timestamp >= m.expiresAt) revert MandateOrQuoteExpired();
        if (saltedAssetHash == bytes32(0)) revert InvalidConfig();

        bool prev = allowedAssetHashes[mandateId][saltedAssetHash];
        if (prev != allowed) {
            allowedAssetHashes[mandateId][saltedAssetHash] = allowed;
            emit AssetAllowlistUpdated(mandateId, saltedAssetHash, allowed);
        }
    }

    /// @notice Owner kill-switch: immediately blocks the agent from both new commits and settlement confirmations.
    function revokeMandate(uint256 mandateId) external {
        Mandate storage m = mandates[mandateId];
        if (m.owner == address(0)) revert MandateNotFound();
        if (msg.sender != m.owner) revert OnlyOwner();
        if (m.revoked) revert MandateAlreadyRevoked();
        m.revoked = true;
        emit MandateRevoked(mandateId, msg.sender);
    }

    function computeCommitDigest(
        uint256 mandateId,
        bytes32 blindedIntentHash,
        bytes32 saltedOriginAssetHash,
        bytes32 saltedDestinationAssetHash,
        uint256 notionalUsdE6,
        uint16 slippageBps,
        ConfidentialityTier tier,
        bool usesPrivateShardBalance,
        uint256 nonce,
        uint64 quoteExpiresAt
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    "WhisperIntent:Commit:v2",
                    block.chainid,
                    address(this),
                    mandateId,
                    blindedIntentHash,
                    saltedOriginAssetHash,
                    saltedDestinationAssetHash,
                    notionalUsdE6,
                    slippageBps,
                    uint8(tier),
                    usesPrivateShardBalance,
                    nonce,
                    quoteExpiresAt
                )
            );
    }

    /// @notice Returns total USD (1e6) spent across the trailing 24 hourly buckets (true rolling 24h cap).
    function rolling24hSpentUsdE6(uint256 mandateId) public view returns (uint256 total) {
        uint256 curHour = block.timestamp / 1 hours;
        uint256 startHour = curHour >= 23 ? curHour - 23 : 0;
        for (uint256 h = startHour; h <= curHour; h++) {
            total += hourlySpentUsdE6[mandateId][h];
        }
    }

    /// @notice Commits a policy-checked blinded NEAR Confidential Intent receipt on BSC.
    ///         Callable directly by `mandate.agent` (empty sig allowed) or by any third-party
    ///         relayer supplying a valid EIP-191 personal_sign signature from `mandate.agent`.
    function commitConfidentialIntent(
        uint256 mandateId,
        bytes32 blindedIntentHash,
        bytes32 saltedOriginAssetHash,
        bytes32 saltedDestinationAssetHash,
        uint256 notionalUsdE6,
        uint16 slippageBps,
        ConfidentialityTier tier,
        bool usesPrivateShardBalance,
        uint256 nonce,
        uint64 quoteExpiresAt,
        bytes calldata agentSignature
    ) external returns (uint256 receiptId) {
        Mandate storage m = mandates[mandateId];
        if (m.owner == address(0)) revert MandateNotFound();
        if (m.revoked) revert MandateAlreadyRevoked();
        if (block.timestamp >= m.expiresAt || block.timestamp > quoteExpiresAt) {
            revert MandateOrQuoteExpired();
        }
        if (blindedIntentHash == bytes32(0)) revert InvalidConfig();
        if (uint8(tier) < uint8(m.minConfidentiality)) {
            revert ConfidentialityPolicyViolation();
        }
        if (m.requirePrivateShardBalance && !usesPrivateShardBalance) {
            revert PrivateShardRequired();
        }
        if (
            saltedOriginAssetHash == saltedDestinationAssetHash ||
            !allowedAssetHashes[mandateId][saltedOriginAssetHash] ||
            !allowedAssetHashes[mandateId][saltedDestinationAssetHash]
        ) {
            revert AssetNotAllowlisted();
        }
        if (notionalUsdE6 == 0 || notionalUsdE6 > m.maxNotionalPerTradeUsdE6) {
            revert PerTradeCapExceeded();
        }
        if (slippageBps > m.maxSlippageBps) {
            revert SlippageCapExceeded();
        }
        if (usedNonces[mandateId][nonce]) {
            revert NonceAlreadyUsed();
        }

        uint256 rollingSpent = rolling24hSpentUsdE6(mandateId);
        if (rollingSpent + notionalUsdE6 > m.dailyCapUsdE6) {
            revert DailyCapExceeded();
        }

        if (msg.sender != m.agent) {
            bytes32 digest = computeCommitDigest(
                mandateId,
                blindedIntentHash,
                saltedOriginAssetHash,
                saltedDestinationAssetHash,
                notionalUsdE6,
                slippageBps,
                tier,
                usesPrivateShardBalance,
                nonce,
                quoteExpiresAt
            );
            bytes32 ethSigned = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
            address recovered = _recoverEip191(ethSigned, agentSignature);
            if (recovered != m.agent) revert UnauthorizedAgent();
        }

        usedNonces[mandateId][nonce] = true;
        uint256 curHour = block.timestamp / 1 hours;
        hourlySpentUsdE6[mandateId][curHour] += notionalUsdE6;

        receiptId = nextReceiptId++;
        receipts[receiptId] = IntentReceipt({
            mandateId: mandateId,
            blindedIntentHash: blindedIntentHash,
            tier: tier,
            usesPrivateShardBalance: usesPrivateShardBalance,
            committedAt: uint64(block.timestamp),
            settled: false,
            blindedSettlementHash: bytes32(0)
        });

        emit ConfidentialIntentCommitted(
            receiptId,
            mandateId,
            blindedIntentHash,
            tier,
            usesPrivateShardBalance,
            msg.sender
        );
    }

    /// @notice Finalizes a receipt with a salted blinded settlement commitment.
    ///         Revoked or expired agents are strictly blocked; the mandate owner may still
    ///         finalize legitimate in-flight receipts after triggering the kill-switch.
    function confirmIntentSettlement(uint256 receiptId, bytes32 blindedSettlementHash) external {
        IntentReceipt storage r = receipts[receiptId];
        if (r.mandateId == 0) revert ReceiptNotFound();
        if (r.settled) revert AlreadySettled();
        if (blindedSettlementHash == bytes32(0)) revert InvalidConfig();

        Mandate storage m = mandates[r.mandateId];
        if (msg.sender == m.agent) {
            if (m.revoked) revert MandateAlreadyRevoked();
            if (block.timestamp >= m.expiresAt) revert MandateOrQuoteExpired();
        } else if (msg.sender != m.owner) {
            revert UnauthorizedAgent();
        }

        r.settled = true;
        r.blindedSettlementHash = blindedSettlementHash;
        emit ConfidentialIntentSettled(receiptId, r.mandateId, blindedSettlementHash);
    }

    function remainingDailyBudgetUsdE6(uint256 mandateId) external view returns (uint256) {
        Mandate storage m = mandates[mandateId];
        if (m.owner == address(0) || m.revoked || block.timestamp >= m.expiresAt) return 0;
        uint256 spent = rolling24hSpentUsdE6(mandateId);
        return spent >= m.dailyCapUsdE6 ? 0 : (m.dailyCapUsdE6 - spent);
    }

    function _recoverEip191(bytes32 ethSignedHash, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) revert InvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidSignature();
        if (uint256(s) > SECP256K1_HALF_N || uint256(s) == 0) revert InvalidSignature();
        address signer = ecrecover(ethSignedHash, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
        return signer;
    }
}
