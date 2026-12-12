//// Shared on-chain types and deterministic ID derivation for RewardRail.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/primitive/bytearray
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}
use rewardrail/merkle.{ProofStep}

/// Asset name of the ProtocolSettings NFT authenticated by `protocol_settings`.
pub const settings_token_name: AssetName = "REWARDRAIL_SETTINGS"

/// Maximum protocol fee in basis points (10% = 1,000 bps).
pub const max_fee_bps: Int = 1_000

/// Maximum flat minimum fee (100 ADA), so settings can never price campaigns out.
pub const max_min_fee_lovelace: Int = 100_000_000

/// Maximum number of fee brackets, keeping fee computation cheap.
pub const max_fee_tiers: Int = 8

/// One marginal fee bracket: `bps` applies to the part of a funding amount
/// above `from` (and below the next bracket's `from`), like income-tax bands.
pub type FeeTier {
  /// Lower bound of the bracket in lovelace (the first bracket starts at 0).
  from: Int,
  /// Fee rate for this bracket in basis points (0..=1_000).
  bps: Int,
}

/// Global RewardRail governance settings stored inside `ContractsLibrary`'s
/// `SettingsDatum.current`.
pub type ProtocolSettings {
  /// Marginal brackets for ADA campaigns, ascending `from`, first `from == 0`.
  fee_tiers: List<FeeTier>,
  /// Flat fee for native-token campaigns, paid in the reward token.
  token_fee_bps: Int,
  /// Minimum fee in lovelace paid on every funding (creation or top-up).
  min_fee_lovelace: Int,
  /// Treasury verification key hash receiving fees.
  fee_collector: VerificationKeyHash,
  /// Emergency pause flag: when True, claims and new funding are paused.
  /// Closing an expired campaign is never paused, so funds cannot be trapped.
  paused: Bool,
}

fn valid_bps(bps: Int) -> Bool {
  bps >= 0 && bps <= max_fee_bps
}

fn valid_tiers(tiers: List<FeeTier>, previous_from: Int) -> Bool {
  when tiers is {
    [] -> True
    [tier, ..rest] ->
      tier.from > previous_from && valid_bps(tier.bps) && valid_tiers(
        rest,
        tier.from,
      )
  }
}

/// Datum validation callback passed to `contracts_library/settings`.
pub fn validate_protocol_settings(data: Data) -> Bool {
  expect settings: ProtocolSettings = data
  expect [first, ..rest] = settings.fee_tiers
  and {
    list.length(settings.fee_tiers) <= max_fee_tiers,
    first.from == 0,
    valid_bps(first.bps),
    valid_tiers(rest, 0),
    valid_bps(settings.token_fee_bps),
    settings.min_fee_lovelace >= 0,
    settings.min_fee_lovelace <= max_min_fee_lovelace,
    bytearray.length(settings.fee_collector) == 28,
  }
}

/// Bracketed fee on `amount` lovelace: each bracket's rate applies only to the
/// slice of `amount` inside it. One final floor division keeps it exact.
pub fn tiered_fee(tiers: List<FeeTier>, amount: Int) -> Int {
  tiered_fee_scaled(tiers, amount) / 10_000
}

fn tiered_fee_scaled(tiers: List<FeeTier>, amount: Int) -> Int {
  when tiers is {
    [] -> 0
    [tier] ->
      if amount > tier.from {
        ( amount - tier.from ) * tier.bps
      } else {
        0
      }
    [tier, next, ..rest] ->
      if amount > tier.from {
        let upper = if amount < next.from {
          amount
        } else {
          next.from
        }
        ( upper - tier.from ) * tier.bps + tiered_fee_scaled(
          [next, ..rest],
          amount,
        )
      } else {
        0
      }
  }
}

/// Fee owed when `amount` units of the reward asset are added to a campaign.
/// Returns `(lovelace_fee, token_fee)`: ADA campaigns pay
/// `max(min_fee, tiered_fee)` in lovelace; token campaigns pay `token_fee_bps`
/// in the reward token plus `min_fee` in lovelace.
pub fn funding_fee(
  settings: ProtocolSettings,
  is_ada: Bool,
  amount: Int,
) -> (Int, Int) {
  if amount <= 0 {
    (0, 0)
  } else if is_ada {
    let fee = tiered_fee(settings.fee_tiers, amount)
    (
      if fee > settings.min_fee_lovelace {
        fee
      } else {
        settings.min_fee_lovelace
      },
      0,
    )
  } else {
    (settings.min_fee_lovelace, amount * settings.token_fee_bps / 10_000)
  }
}

/// On-chain state of a RewardRail incentive campaign UTxO.
pub type CampaignDatum {
  /// Unique 32-byte campaign identifier (equals the campaign thread NFT name).
  campaign_id: ByteArray,
  /// Protocol / creator verification key hash.
  creator: VerificationKeyHash,
  /// Reward asset PolicyId (`#""` for ADA/lovelace).
  reward_policy: PolicyId,
  /// Reward asset AssetName (`#""` for ADA/lovelace).
  reward_asset_name: AssetName,
  /// 32-byte `blake2b_256` Merkle root of `(index, claimant, amount)` leaves.
  merkle_root: ByteArray,
  /// Compact anti-double-claim bitfield (1 bit per leaf index).
  claimed_bitmap: ByteArray,
  /// Cumulative reward units claimed so far.
  total_claimed: Int,
  /// POSIX timestamp (ms) after which `creator` may close and reclaim remainder.
  deadline: Int,
  /// Linear vesting duration in ms (`0` = instant payout; `> 0` = locks into
  /// `ContractsLibrary`'s `reward_vesting` validator).
  vesting_duration_ms: Int,
}

/// Minting redeemer for the campaign thread NFT.
pub type CampaignMintRedeemer {
  /// Mints 1 unique thread NFT derived from `seed_utxo` and locks it at the
  /// campaign script address with a valid initial `CampaignDatum`.
  MintCampaign { seed_utxo: OutputReference }
  /// Burns 1 campaign thread NFT when closing an expired campaign.
  BurnCampaign { campaign_id: ByteArray }
}

/// Spending redeemer for a campaign UTxO.
pub type CampaignSpendRedeemer {
  /// Claim allocated rewards using a `blake2b_256` Merkle proof.
  Claim {
    index: Int,
    claimant: VerificationKeyHash,
    amount: Int,
    proof: List<ProofStep>,
  }
  /// Publish a new Merkle root (e.g. next epoch distribution) and optionally
  /// top up funds or reset the claim bitmap.
  UpdateRoot { new_merkle_root: ByteArray, reset_bitmap: Bool }
  /// Close the campaign after `deadline`, burning the thread NFT and reclaiming
  /// all remaining rewards.
  Close
}

/// Derive a deterministic 32-byte `campaign_id` from the consumed one-shot
/// `seed_utxo`: `blake2b_256(tx_id || be4(output_index))`.
pub fn derive_campaign_id(seed_utxo: OutputReference) -> ByteArray {
  let index_bytes = bytearray.from_int_big_endian(seed_utxo.output_index, 4)
  blake2b_256(bytearray.concat(seed_utxo.transaction_id, index_bytes))
}
