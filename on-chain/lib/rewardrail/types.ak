//// Shared on-chain types and deterministic ID derivation for RewardRail.

use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/primitive/bytearray
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}
use rewardrail/merkle.{ProofStep}

/// Asset name of the ProtocolSettings NFT authenticated by `protocol_settings`.
pub const settings_token_name: AssetName = "REWARDRAIL_SETTINGS"

/// Maximum protocol fee in basis points (10% = 1,000 bps).
pub const max_fee_bps: Int = 1_000

/// Global RewardRail governance settings stored inside `ContractsLibrary`'s
/// `SettingsDatum.current`.
pub type ProtocolSettings {
  /// Protocol fee in basis points (0..=1_000).
  fee_bps: Int,
  /// Treasury verification key hash receiving fees.
  fee_collector: VerificationKeyHash,
  /// Emergency pause flag: when True, campaign claims are paused.
  paused: Bool,
}

/// Datum validation callback passed to `contracts_library/settings`.
pub fn validate_protocol_settings(data: Data) -> Bool {
  expect settings: ProtocolSettings = data
  settings.fee_bps >= 0 && settings.fee_bps <= max_fee_bps && bytearray.length(
    settings.fee_collector,
  ) == 28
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
