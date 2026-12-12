# RewardRail Protocol Specification

**RewardRail** is an open, Merkle-tree-based on-chain incentive and verifiable reward distribution protocol for Cardano (Plutus V3 / Aiken v1.1.24).

## 1. Actors

| Actor | Role |
|---|---|
| **Protocol / Campaign Creator** | Launches and funds incentive campaigns with ADA or native tokens, publishes `blake2b_256` Merkle roots per distribution period, optionally tops up rewards, and reclaims unspent funds after the campaign deadline. |
| **Claimant (User)** | Eligible DeFi participant who submits a Merkle proof to claim allocated rewards—either immediately to their wallet or locked into a linear vesting schedule via `ContractsLibrary`. |
| **Protocol Governance (Optional)** | Manages global `ProtocolSettings` (fee basis points, fee collector, emergency pause) via `ContractsLibrary`'s delayed-apply `settings` NFT. |

## 2. Assets

- **Campaign Thread NFT:** Minted once per campaign under the `campaign` multivalidator's `PolicyId`. Its `AssetName` is `campaign_id = blake2b_256(seed_utxo.transaction_id || be4(seed_utxo.output_index))`. Exactly `1` token is minted when creating a campaign and burned (`-1`) when closing it.
- **Reward Asset:** Either ADA (`policy_id = #""`, `asset_name = #""`) or any Cardano native token (`(reward_policy, reward_asset_name)`).
- **Protocol Settings NFT (Optional):** Single NFT minted by `protocol_settings` (`contracts_library/settings`) authenticating the reference input holding `ProtocolSettings`.

## 3. Cryptography & State Primitives

### 3.1 Leaf Encoding & `blake2b_256` Merkle Tree

Each claimable reward entry `(index, claimant, amount)` is serialized with fixed-width big-endian fields and hashed with `blake2b_256`:

```text
leaf = blake2b_256(be4(index) || claimant_vkh_28 || be8(amount))
```

Internal nodes are hashed directionally according to the proof step:

- `Left(sibling)` → `blake2b_256(sibling || current)`
- `Right(sibling)` → `blake2b_256(current || sibling)`

### 3.2 Anti-Double-Claim Bitmap

`claimed_bitmap` is a compact `ByteArray` where bit `index % 8` of byte `index / 8` (MSB-first or LSB-first — specifically **bit `7 - (index % 8)`**, i.e., `128 >> (index % 8)`, standard big-endian bit order) records whether leaf `index` has been claimed.

- Indices beyond `length(claimed_bitmap) * 8` are implicitly `0` (unclaimed).
- Marking `index` as claimed sets that bit to `1`, zero-padding the byte array on the right if `index / 8 >= length(claimed_bitmap)`.
- Maximum supported bitmap size is bounded (e.g., `index >= 0`), preventing unbounded datum growth.

## 4. Validators

### 4.1 `campaign` (Multivalidator: `mint` + `spend`)

**Parameters:**
- `settings_policy: PolicyId` — If `#""`, the protocol fee and pause checks are disabled (local tests). Otherwise `MintCampaign`, `Claim` and funded `UpdateRoot` require a reference input holding the `protocol_settings` NFT, read with `contracts_library/settings/utils.get_settings_datum`.
- `vesting_script_hash: ScriptHash` — Script hash of `reward_vesting` (`contracts_library/vesting/linear`) used to verify vested claim outputs when `vesting_duration_ms > 0`.
- `stake_key: ByteArray` — Staking key every campaign UTxO must delegate with (`#""` = no stake credential). Unclaimed ADA earns staking rewards for the protocol treasury; delegation never affects who can spend the UTxO.

**Protocol fee (`fee_paid`):** with settings configured, a funding of `amount` reward units requires `!settings.paused` and outputs to `VerificationKey(settings.fee_collector)` whose inline datum is exactly the campaign's `campaign_id`, together holding at least `funding_fee(settings, is_ada, amount)`:
- ADA campaigns: `max(min_fee_lovelace, tiered_fee(fee_tiers, amount))` lovelace. `tiered_fee` applies each bracket's `bps` only to the part of `amount` between its `from` and the next bracket's `from`, with one floor division by 10,000 at the end.
- Native-token campaigns: `amount * token_fee_bps / 10_000` of the reward token, plus `min_fee_lovelace` lovelace.

The campaign-id tag makes a fee output count for one campaign only (wallet change never counts, and one output cannot pay for two fundings) and makes treasury revenue auditable per campaign.

**Datum (`CampaignDatum`):**
- `campaign_id: ByteArray` (32 bytes, equals thread NFT asset name)
- `creator: VerificationKeyHash` (28 bytes)
- `reward_policy: PolicyId`
- `reward_asset_name: AssetName`
- `merkle_root: ByteArray` (32 bytes)
- `claimed_bitmap: ByteArray`
- `total_claimed: Int`
- `deadline: Int` (POSIX ms)
- `vesting_duration_ms: Int` (`0` = instant payout; `> 0` = linear vesting)

**Mint Redeemer (`CampaignMintRedeemer`):**
- `MintCampaign { seed_utxo: OutputReference }`:
  1. `seed_utxo` must be spent in `tx.inputs`.
  2. `campaign_id == derive_campaign_id(seed_utxo)`.
  3. Mints exactly `1` of `(own_policy, campaign_id)`.
  4. Produces an output at `Script(own_policy)` carrying the thread NFT and a valid inline `CampaignDatum` (`campaign_id` matches, `length(merkle_root) == 32`, `claimed_bitmap == #""`, `total_claimed == 0`, `deadline > 0`, `vesting_duration_ms >= 0`, `length(creator) == 28`).
  5. Spends no input locked at `Script(own_policy)`.
  6. The campaign output's stake credential is `Inline(VerificationKey(stake_key))` (none when `stake_key == #""`).
  7. `fee_paid` on the reward units locked in the campaign output (for ADA campaigns, all its lovelace).
- `BurnCampaign { campaign_id: ByteArray }`:
  1. Burns exactly `-1` of `(own_policy, campaign_id)`.

**Spend Redeemer (`CampaignSpendRedeemer`):** every spend requires that exactly one transaction input is locked at `Script(own_policy)`.
- `Claim { index, claimant, amount, proof }`:
  1. If `settings_policy != #""`, reads `ProtocolSettings` from `tx.reference_inputs` via `contracts_library/settings/utils.get_settings_datum` and requires `!settings.paused`.
  2. `claimant` must sign the transaction (`extra_signatories`).
  3. `index >= 0` and `amount > 0`.
  4. `!bitmap.is_claimed(datum.claimed_bitmap, index)`.
  5. `merkle.verify_proof(leaf(index, claimant, amount), proof, datum.merkle_root)` must be `True`.
  6. Continuing output at the same script address carrying the thread NFT `(own_policy, datum.campaign_id, 1)`:
     - Inline datum has `claimed_bitmap == bitmap.set_claimed(datum.claimed_bitmap, index)` and `total_claimed == datum.total_claimed + amount`; all other fields unchanged.
     - Remaining reward quantity `>= input_reward_qty - amount`.
  7. Payout output:
     - If `vesting_duration_ms == 0`: an output to `VerificationKey(claimant)` receives `>= amount` of the reward asset.
     - If `vesting_duration_ms > 0`: `tx.validity_range.lower_bound` has `Finite(now)`, and an output to `Script(vesting_script_hash)` receives `>= amount` of the reward asset with an inline `VestingDatum` (`beneficiary = VerificationKey(claimant)`, `locker = VerificationKey(datum.creator)`, `vesting = [VestedAsset { policy, name, total: amount }]`, `start_time = now`, `end_time = now + vesting_duration_ms`, `recovery_time > end_time`).
- `UpdateRoot { new_merkle_root, reset_bitmap }`:
  1. `datum.creator` must sign the transaction.
  2. `length(new_merkle_root) == 32`.
  3. Continuing output at the same script address carries the thread NFT, reward quantity `>= input_reward_qty`, lovelace `>= input_lovelace`, updated `merkle_root`, optionally reset `claimed_bitmap` (to `#""`), and all immutable fields preserved.
  4. If the reward quantity grows by `top_up > 0`, `fee_paid` on `top_up`.
- `Close` (never paused, so funds cannot be trapped by governance):
  1. `datum.creator` must sign the transaction.
  2. `tx.validity_range` is entirely after `datum.deadline`.
  3. Thread NFT `(own_policy, datum.campaign_id, -1)` is burned in `tx.mint`.

### 4.2 `reward_vesting` (`contracts_library/vesting/linear`)

Thin Plutus V3 spending validator delegating `Claim` and `Cancel` to `contracts_library/vesting/linear.{validate_claim, validate_cancel}`.

### 4.3 `protocol_settings` (`contracts_library/settings/reference`)

Thin Plutus V3 multivalidator delegating `spend` and `mint` to `contracts_library/settings/reference.{reference_spend, reference_mint}` with `ProtocolSettings` datum validation:

`ProtocolSettings { fee_tiers: List<FeeTier { from, bps }>, token_fee_bps, min_fee_lovelace, fee_collector, paused }`, valid when: 1 to 8 brackets, the first `from == 0`, `from` strictly ascending, every rate in `0..=1_000` bps (at most 10%), `0 <= min_fee_lovelace <= 100 ADA`, `length(fee_collector) == 28`.

Parameters: `seed_utxo` (one-shot settings NFT), `propose_auth` and `apply_auth` (the admin key), `apply_delay` (governance timelock in ms). A change is proposed into `next` with `next_apply >= tx upper bound + apply_delay`, and applied by a second transaction whose lower bound is `>= next_apply`.

Default pricing (Merkl-aligned): 3% up to 10,000 ADA, 2.25% to 100,000, 1.75% to 1,000,000, 1.5% above; 3% for token campaigns; 5 ADA minimum.

## 5. Security Invariants

1. **No double claims:** Each `(campaign_id, merkle_root, index)` can be claimed at most once because bit `index` transitions monotonically `0 -> 1` in `claimed_bitmap`.
2. **No forged rewards:** Every claim requires a valid `blake2b_256` Merkle proof committed in the on-chain `merkle_root` and a signature from the exact `claimant`.
3. **Campaign fund conservation:** A `Claim` transaction can reduce the campaign UTxO's reward balance by at most `amount`, and must preserve the thread NFT at the campaign script address.
4. **No premature rug-pull:** `Close` is rejected until `validity_range` is strictly after `datum.deadline`, and requires burning the thread NFT.
5. **Vesting enforcement:** When `vesting_duration_ms > 0`, rewards cannot bypass the linear vesting contract; the output must go to `vesting_script_hash` with a well-formed inline `VestingDatum`.
6. **Every claim stays payable (off-chain policy):** The ledger requires every output, including the continuing campaign output, to hold a minimum of ADA proportional to its size (`coinsPerUTxOByte`). The validator already accepts extra lovelace in the continuation (`lovelace_of(cont) >= input_lovelace - amount`), so the off-chain `createCampaign` locks a **min-ADA reserve** on top of the rewards. The reserve is sized for the campaign's largest reachable state: a full `claimed_bitmap` for 2048 recipients and maximal integers. The last claim can therefore always leave a valid continuation, and the reserve returns to the creator on `Close`. Native-token campaigns use the same reserve as their lovelace. `claimReward` refuses, with an explicit error, a claim whose continuation would fall below min-ADA (campaigns funded without a reserve).
7. **One campaign per transaction (no double satisfaction):** payout, vesting and fee checks inspect the transaction's outputs. Spending exactly one campaign per transaction, and none in a creation, means no output can be counted for two campaign actions; fee outputs are additionally tagged with their campaign id.
8. **Fees cannot be skipped:** with settings configured the fee is checked on creation and on every top-up, and the settings reference input is mandatory, so a campaign cannot be opened small and funded later fee-free.
9. **Governance cannot trap funds:** pause stops claims and new funding, but `Close` ignores it, so creators always recover their remaining funds after the deadline.
