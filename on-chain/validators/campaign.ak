//// RewardRail Campaign multivalidator (`mint` + `spend`).
////
//// Parameters:
//// - `settings_policy`: `ContractsLibrary` settings NFT policy (`#""` disables
////   the protocol fee and pause checks, e.g. for local tests).
//// - `vesting_script_hash`: `ContractsLibrary` linear vesting validator.
//// - `stake_key`: staking key every campaign UTxO must delegate with (`#""`
////   = no stake credential). Unclaimed ADA earns staking rewards for the
////   protocol treasury while it waits; it never affects who can spend it.
////
//// - `mint`:
////   - `MintCampaign`: one-shot thread NFT (`campaign_id = derive_campaign_id
////     (seed_utxo)`) locked with a clean `CampaignDatum`, the protocol fee
////     paid to the treasury, and no existing campaign spent in the same tx.
////   - `BurnCampaign`: burns the thread NFT when a campaign is closed.
//// - `spend` (exactly one campaign input per transaction):
////   - `Claim`: verifies the `blake2b_256` Merkle proof, the claimant's
////     signature and the claim bitmap, respects the settings pause, keeps the
////     remaining funds in the campaign and pays the claimant directly or into
////     `ContractsLibrary` vesting.
////   - `UpdateRoot`: the creator publishes a new Merkle root and may top up
////     funds (the protocol fee applies to the top-up) or reset the bitmap.
////   - `Close`: the creator burns the thread NFT and reclaims what is left,
////     strictly after `deadline`. Never paused, so funds cannot be trapped.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite, is_entirely_after}
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, StakeCredential, VerificationKey}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as cl_settings_types
use contracts_library/settings/utils as settings_utils
use contracts_library/vesting/types.{VestedAsset,
  VestingDatum} as cl_vesting_types
use rewardrail/bitmap
use rewardrail/merkle.{Left, Right}
use rewardrail/types.{
  BurnCampaign, CampaignDatum, CampaignMintRedeemer, CampaignSpendRedeemer,
  Claim, Close, FeeTier, MintCampaign, ProtocolSettings, UpdateRoot,
  derive_campaign_id, funding_fee, settings_token_name,
}

validator campaign(
  settings_policy: PolicyId,
  vesting_script_hash: ScriptHash,
  stake_key: ByteArray,
) {
  mint(redeemer: CampaignMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    let Transaction { inputs, outputs, mint, .. } = tx
    expect [Pair(asset_name, qty)] = mint
      |> assets.tokens(own_policy)
      |> dict.to_pairs()

    when redeemer is {
      MintCampaign { seed_utxo } -> {
        let expected_id = derive_campaign_id(seed_utxo)
        // One-shot uniqueness: `seed_utxo` must be consumed in this tx.
        expect Some(_) = find_input(inputs, seed_utxo)
        expect asset_name == expected_id && qty == 1

        // A creation never spends an existing campaign, so one fee payment
        // or payout can never be counted for two campaign actions.
        expect count_campaign_inputs(inputs, own_policy) == 0

        // Thread NFT must land in an output at this script's address with a
        // valid initial inline `CampaignDatum`.
        expect Some(campaign_out) = list.find(
          outputs,
          fn(out) {
            out.address.payment_credential == Script(own_policy) && assets.quantity_of(
              out.value,
              own_policy,
              expected_id,
            ) == 1
          },
        )
        expect InlineDatum(raw_datum) = campaign_out.datum
        expect d: CampaignDatum = raw_datum

        // Unclaimed funds delegate to the protocol's staking key.
        expect
          campaign_out.address.stake_credential == campaign_stake(stake_key)

        // Protocol fee on the funds locked at creation (and not paused).
        expect
          fee_paid(
            tx,
            settings_policy,
            d.campaign_id,
            d.reward_policy,
            d.reward_asset_name,
            reward_quantity(campaign_out.value, d),
          )

        d.campaign_id == expected_id && bytearray.length(d.creator) == 28 && bytearray.length(
          d.merkle_root,
        ) == 32 && d.claimed_bitmap == #"" && d.total_claimed == 0 && d.deadline > 0 && d.vesting_duration_ms >= 0 && campaign_out.reference_script == None
      }

      BurnCampaign { campaign_id } -> asset_name == campaign_id && qty == -1
    }
  }

  spend(
    datum_opt: Option<CampaignDatum>,
    redeemer: CampaignSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_policy) = own_input.output.address.payment_credential

    // Authentic campaign UTxO must hold its own thread NFT.
    expect
      assets.quantity_of(own_input.output.value, own_policy, datum.campaign_id) == 1

    // Exactly one campaign per transaction. Payout, vesting and fee checks
    // look at the transaction's outputs; with two campaigns spent together a
    // single output could satisfy both (double satisfaction).
    expect count_campaign_inputs(tx.inputs, own_policy) == 1

    let input_reward_qty = reward_quantity(own_input.output.value, datum)
    let input_lovelace = assets.lovelace_of(own_input.output.value)
    let is_ada = datum.reward_policy == assets.ada_policy_id

    when redeemer is {
      Claim { index, claimant, amount, proof } -> {
        // Optional ContractsLibrary Settings check: respect emergency pause.
        expect check_not_paused(tx, settings_policy)

        // Claimant must sign the transaction.
        expect list.has(tx.extra_signatories, claimant)

        // Basic bounds & anti-double-claim bitmap check.
        expect index >= 0 && amount > 0
        expect !bitmap.is_claimed(datum.claimed_bitmap, index)

        // Verify blake2b_256 Merkle inclusion proof.
        let leaf = merkle.hash_leaf(index, claimant, amount)
        expect merkle.verify_proof(leaf, proof, datum.merkle_root)

        // Continuing campaign output must preserve thread NFT, remaining
        // rewards, and updated bitmap / total_claimed.
        let expected_datum = CampaignDatum {
          ..datum,
          claimed_bitmap: bitmap.set_claimed(datum.claimed_bitmap, index),
          total_claimed: datum.total_claimed + amount,
        }
        let cont = find_continuation(
          tx.outputs,
          own_input.output.address,
          own_policy,
          expected_datum,
        )
        expect reward_quantity(cont.value, datum) >= input_reward_qty - amount
        expect
          assets.lovelace_of(cont.value) >= if is_ada {
            input_lovelace - amount
          } else {
            input_lovelace
          }

        // Verify reward payout: instant or locked into ContractsLibrary vesting.
        if datum.vesting_duration_ms == 0 {
          paid_to_claimant(
            tx.outputs,
            claimant,
            datum.reward_policy,
            datum.reward_asset_name,
            amount,
          )
        } else {
          expect Finite(now) = tx.validity_range.lower_bound.bound_type
          paid_to_vesting(
            tx.outputs,
            vesting_script_hash,
            claimant,
            datum.creator,
            datum.reward_policy,
            datum.reward_asset_name,
            amount,
            now,
            datum.vesting_duration_ms,
          )
        }
      }

      UpdateRoot { new_merkle_root, reset_bitmap } -> {
        expect list.has(tx.extra_signatories, datum.creator)
        expect bytearray.length(new_merkle_root) == 32

        let expected_datum = CampaignDatum {
          ..datum,
          merkle_root: new_merkle_root,
          claimed_bitmap: if reset_bitmap {
            #""
          } else {
            datum.claimed_bitmap
          },
        }
        let cont = find_continuation(
          tx.outputs,
          own_input.output.address,
          own_policy,
          expected_datum,
        )
        let cont_reward_qty = reward_quantity(cont.value, datum)
        expect cont_reward_qty >= input_reward_qty
        expect assets.lovelace_of(cont.value) >= input_lovelace

        // A top-up pays the protocol fee like a creation does, so a campaign
        // cannot be opened with 1 ADA and funded later fee-free.
        let top_up = cont_reward_qty - input_reward_qty
        if top_up > 0 {
          fee_paid(
            tx,
            settings_policy,
            datum.campaign_id,
            datum.reward_policy,
            datum.reward_asset_name,
            top_up,
          )
        } else {
          True
        }
      }

      Close -> {
        expect list.has(tx.extra_signatories, datum.creator)
        expect is_entirely_after(tx.validity_range, datum.deadline)
        assets.quantity_of(tx.mint, own_policy, datum.campaign_id) == -1
      }
    }
  }

  else(_) {
    fail
  }
}

/// Stake credential campaign UTxOs must carry for a given `stake_key`.
fn campaign_stake(stake_key: ByteArray) -> Option<StakeCredential> {
  if stake_key == #"" {
    None
  } else {
    Some(Inline(VerificationKey(stake_key)))
  }
}

/// Number of transaction inputs locked at the campaign script.
fn count_campaign_inputs(inputs: List<Input>, own_policy: PolicyId) -> Int {
  list.count(
    inputs,
    fn(input) { input.output.address.payment_credential == Script(own_policy) },
  )
}

/// Units of the campaign's reward asset in `value` (lovelace for ADA).
fn reward_quantity(value, d: CampaignDatum) -> Int {
  assets.quantity_of(value, d.reward_policy, d.reward_asset_name)
}

/// Read `ProtocolSettings` from the `ContractsLibrary` settings reference
/// input. Fails if the transaction does not reference it.
fn read_settings(tx: Transaction, settings_policy: PolicyId) -> ProtocolSettings {
  let settings_datum = settings_utils.get_settings_datum(
    tx,
    settings_policy,
    settings_token_name,
  )
  expect ps: ProtocolSettings = settings_datum.current
  ps
}

/// If `settings_policy` is configured (non-empty), read `ProtocolSettings` from
/// the `ContractsLibrary` settings reference input and ensure `!paused`.
fn check_not_paused(tx: Transaction, settings_policy: PolicyId) -> Bool {
  if settings_policy == #"" {
    True
  } else {
    !read_settings(tx, settings_policy).paused
  }
}

/// With settings configured: the protocol is not paused and the treasury
/// receives the fee owed on `amount` new reward units, in outputs tagged with
/// this campaign's id as inline datum. The tag makes every fee payment unique
/// to one campaign (no output can pay for two fundings, and wallet change
/// never counts) and makes treasury revenue auditable per campaign on-chain.
fn fee_paid(
  tx: Transaction,
  settings_policy: PolicyId,
  campaign_id: ByteArray,
  reward_policy: PolicyId,
  reward_asset_name: AssetName,
  amount: Int,
) -> Bool {
  if settings_policy == #"" {
    True
  } else {
    let ps = read_settings(tx, settings_policy)
    expect !ps.paused
    let (lovelace_fee, token_fee) = funding_fee(
      ps,
      reward_policy == assets.ada_policy_id,
      amount,
    )
    let paid = list.foldl(
      tx.outputs,
      assets.zero,
      fn(out, acc) {
        if out.address.payment_credential == VerificationKey(ps.fee_collector) && out.datum == InlineDatum(
          campaign_id,
        ) {
          assets.merge(acc, out.value)
        } else {
          acc
        }
      },
    )
    assets.lovelace_of(paid) >= lovelace_fee && assets.quantity_of(
      paid,
      reward_policy,
      reward_asset_name,
    ) >= token_fee
  }
}

/// The single continuing campaign output: same address (so the same stake
/// credential), carrying the thread NFT and exactly `expected_datum`.
fn find_continuation(
  outputs: List<Output>,
  own_address: Address,
  own_policy: PolicyId,
  expected_datum: CampaignDatum,
) -> Output {
  let matching = list.filter(
    outputs,
    fn(out) {
      out.address == own_address && assets.quantity_of(
        out.value,
        own_policy,
        expected_datum.campaign_id,
      ) == 1
    },
  )
  expect [cont] = matching
  expect cont.reference_script == None
  expect InlineDatum(raw_datum) = cont.datum
  expect cont_datum: CampaignDatum = raw_datum
  expect cont_datum == expected_datum
  cont
}

/// Verify that `claimant` receives at least `amount` of the reward asset across
/// outputs addressed to `VerificationKey(claimant)`.
fn paid_to_claimant(
  outputs: List<Output>,
  claimant: VerificationKeyHash,
  reward_policy: PolicyId,
  reward_asset_name: AssetName,
  amount: Int,
) -> Bool {
  let total_paid = list.foldl(
    outputs,
    0,
    fn(out, acc) {
      if out.address.payment_credential == VerificationKey(claimant) {
        acc + assets.quantity_of(out.value, reward_policy, reward_asset_name)
      } else {
        acc
      }
    },
  )
  total_paid >= amount
}

/// Verify that claimed rewards are locked at `Script(vesting_script_hash)` with
/// a well-formed `ContractsLibrary` `VestingDatum` for `claimant`.
fn paid_to_vesting(
  outputs: List<Output>,
  vesting_script_hash: ScriptHash,
  claimant: VerificationKeyHash,
  creator: VerificationKeyHash,
  reward_policy: PolicyId,
  reward_asset_name: AssetName,
  amount: Int,
  now: Int,
  vesting_duration_ms: Int,
) -> Bool {
  expect bytearray.length(vesting_script_hash) == 28
  let expected_end = now + vesting_duration_ms
  let expected_bundle = [
    VestedAsset {
      policy: reward_policy,
      name: reward_asset_name,
      total: amount,
    },
  ]

  list.any(
    outputs,
    fn(out) {
      if out.address.payment_credential == Script(vesting_script_hash) && assets.quantity_of(
        out.value,
        reward_policy,
        reward_asset_name,
      ) >= amount && out.reference_script == None {
        when out.datum is {
          InlineDatum(raw_vd) -> {
            expect vd: VestingDatum = raw_vd
            vd.beneficiary == VerificationKey(claimant) && vd.locker == VerificationKey(
              creator,
            ) && vd.vesting == expected_bundle && vd.start_time == now && vd.end_time == expected_end && vd.recovery_time > expected_end
          }
          _ -> False
        }
      } else {
        False
      }
    },
  )
}

// --------------------------------- TESTS --------------------------------------

const test_campaign_policy: PolicyId =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const test_settings_policy: PolicyId =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_vesting_hash: ScriptHash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const test_reward_policy: PolicyId =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const test_reward_name: AssetName = "RWRD"

const test_creator: VerificationKeyHash =
  #"11111111111111111111111111111111111111111111111111111111"

const test_alice: VerificationKeyHash =
  #"22222222222222222222222222222222222222222222222222222222"

const test_bob: VerificationKeyHash =
  #"33333333333333333333333333333333333333333333333333333333"

const test_deadline: Int = 2_000_000_000_000

const test_treasury: VerificationKeyHash =
  #"44444444444444444444444444444444444444444444444444444444"

const test_stake_key: ByteArray =
  #"55555555555555555555555555555555555555555555555555555555"

/// Merkl-style brackets: 3% to 10k ADA, 2.25% to 100k, 1.75% to 1M, then 1.5%.
fn test_settings(paused: Bool) -> ProtocolSettings {
  ProtocolSettings {
    fee_tiers: [
      FeeTier { from: 0, bps: 300 },
      FeeTier { from: 10_000_000_000, bps: 225 },
      FeeTier { from: 100_000_000_000, bps: 175 },
      FeeTier { from: 1_000_000_000_000, bps: 150 },
    ],
    token_fee_bps: 300,
    min_fee_lovelace: 5_000_000,
    fee_collector: test_treasury,
    paused,
  }
}

fn seed_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"9999999999999999999999999999999999999999999999999999999999999999",
    output_index: 0,
  }
}

fn campaign_script_addr() -> Address {
  address.from_script(test_campaign_policy)
}

fn two_leaf_tree() -> (ByteArray, ByteArray, ByteArray) {
  let l0 = merkle.hash_leaf(0, test_alice, 5_000_000)
  let l1 = merkle.hash_leaf(1, test_bob, 10_000_000)
  let root = merkle.hash_pair(l0, l1)
  (l0, l1, root)
}

fn base_campaign_datum(
  root: ByteArray,
  reward_policy: PolicyId,
  reward_asset_name: AssetName,
  vesting_duration_ms: Int,
) -> CampaignDatum {
  CampaignDatum {
    campaign_id: derive_campaign_id(seed_ref()),
    creator: test_creator,
    reward_policy,
    reward_asset_name,
    merkle_root: root,
    claimed_bitmap: #"",
    total_claimed: 0,
    deadline: test_deadline,
    vesting_duration_ms,
  }
}

fn settings_ref_input(paused: Bool) -> Input {
  let ps = test_settings(paused)
  let sd = SettingsDatum { current: ps, next: None, next_apply: None }
  Input {
    output_reference: OutputReference {
      transaction_id: #"8888888888888888888888888888888888888888888888888888888888888888",
      output_index: 0,
    },
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, settings_token_name, 1),
      datum: InlineDatum(sd),
      reference_script: None,
    },
  }
}

test success_mint_campaign() {
  let (_, _, root) = two_leaf_tree()
  let sref = seed_ref()
  let cid = derive_campaign_id(sref)
  let datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)

  let seed_in = Input {
    output_reference: sref,
    output: Output {
      address: address.from_verification_key(test_creator),
      value: from_lovelace(50_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let camp_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [seed_in],
    outputs: [camp_out],
    mint: from_asset(test_campaign_policy, cid, 1),
  }

  campaign.mint(
    #"",
    test_vesting_hash,
    #"",
    MintCampaign { seed_utxo: sref },
    test_campaign_policy,
    tx,
  )
}

test fail_mint_campaign_without_seed_utxo() fail {
  let (_, _, root) = two_leaf_tree()
  let sref = seed_ref()
  let cid = derive_campaign_id(sref)
  let datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)

  let camp_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [],
    outputs: [camp_out],
    mint: from_asset(test_campaign_policy, cid, 1),
  }

  campaign.mint(
    #"",
    test_vesting_hash,
    #"",
    MintCampaign { seed_utxo: sref },
    test_campaign_policy,
    tx,
  )
}

test fail_mint_campaign_nonzero_bitmap() fail {
  let (_, _, root) = two_leaf_tree()
  let sref = seed_ref()
  let cid = derive_campaign_id(sref)
  let bad_datum = CampaignDatum {
    ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
    claimed_bitmap: #"80",
  }

  let seed_in = Input {
    output_reference: sref,
    output: Output {
      address: address.from_verification_key(test_creator),
      value: from_lovelace(50_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let camp_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(bad_datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [seed_in],
    outputs: [camp_out],
    mint: from_asset(test_campaign_policy, cid, 1),
  }

  campaign.mint(
    #"",
    test_vesting_hash,
    #"",
    MintCampaign { seed_utxo: sref },
    test_campaign_policy,
    tx,
  )
}

test success_claim_ada_instant() {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test success_claim_native_token_instant() {
  let (l0, _, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(
    root,
    test_reward_policy,
    test_reward_name,
    0,
  )
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"40",
    total_claimed: 10_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(2_000_000)
        |> add(test_campaign_policy, cid, 1)
        |> add(test_reward_policy, test_reward_name, 100_000_000),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(2_000_000)
      |> add(test_campaign_policy, cid, 1)
      |> add(test_reward_policy, test_reward_name, 90_000_000),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let bob_out = Output {
    address: address.from_verification_key(test_bob),
    value: from_lovelace(2_000_000)
      |> add(test_reward_policy, test_reward_name, 10_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, bob_out],
    extra_signatories: [test_bob],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 1,
      claimant: test_bob,
      amount: 10_000_000,
      proof: [Left(l0)],
    },
    camp_ref,
    tx,
  )
}

test fail_double_claim_blocked_by_bitmap() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  // Bit 0 is ALREADY claimed (#"80")!
  let in_datum = CampaignDatum {
    ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(10_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(CampaignDatum { ..in_datum, total_claimed: 10_000_000 }),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test fail_claim_with_invalid_merkle_proof() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 9_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(11_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(9_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 9_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test fail_claim_without_claimant_signature() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_bob],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test fail_claim_draining_campaign_funds() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  // Only returns 10 ADA instead of 15 ADA!
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(10_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test success_claim_with_unpaused_settings() {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    reference_inputs: [settings_ref_input(False)],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    test_settings_policy,
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test fail_claim_when_protocol_paused() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    reference_inputs: [settings_ref_input(True)],
    outputs: [cont_out, alice_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    test_settings_policy,
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test success_claim_with_linear_vesting() {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let duration = 86_400_000
  let now = 1_700_000_000_000
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", duration)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let vesting_datum = VestingDatum {
    beneficiary: VerificationKey(test_alice),
    locker: VerificationKey(test_creator),
    vesting: [
      VestedAsset { policy: assets.ada_policy_id, name: #"", total: 5_000_000 },
    ],
    start_time: now,
    end_time: now + duration,
    recovery_time: now + duration + 86_400_000,
  }
  let vesting_out = Output {
    address: address.from_script(test_vesting_hash),
    value: from_lovelace(5_000_000),
    datum: InlineDatum(vesting_datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, vesting_out],
    validity_range: interval.after(now),
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test fail_vested_claim_bypassing_vesting_contract() fail {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let duration = 86_400_000
  let now = 1_700_000_000_000
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", duration)
  let out_datum = CampaignDatum {
    ..in_datum,
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  // Tries to pay directly to Alice instead of vesting_script_hash!
  let alice_out = Output {
    address: address.from_verification_key(test_alice),
    value: from_lovelace(5_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out, alice_out],
    validity_range: interval.after(now),
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    camp_ref,
    tx,
  )
}

test success_update_root_and_reset_bitmap() {
  let (_, _, root) = two_leaf_tree()
  let new_root = merkle.hash_leaf(0, test_bob, 25_000_000)
  let cid = derive_campaign_id(seed_ref())
  let in_datum = CampaignDatum {
    ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
    claimed_bitmap: #"80",
    total_claimed: 5_000_000,
  }
  let out_datum = CampaignDatum {
    ..in_datum,
    merkle_root: new_root,
    claimed_bitmap: #"",
  }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(30_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out],
    extra_signatories: [test_creator],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    UpdateRoot { new_merkle_root: new_root, reset_bitmap: True },
    camp_ref,
    tx,
  )
}

test fail_update_root_unauthorized() fail {
  let (_, _, root) = two_leaf_tree()
  let new_root = merkle.hash_leaf(0, test_bob, 25_000_000)
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum { ..in_datum, merkle_root: new_root }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: campaign_script_addr(),
    value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    outputs: [cont_out],
    extra_signatories: [test_alice],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    UpdateRoot { new_merkle_root: new_root, reset_bitmap: False },
    camp_ref,
    tx,
  )
}

test success_close_after_deadline() {
  let (_, _, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    mint: from_asset(test_campaign_policy, cid, -1),
    validity_range: interval.entirely_after(test_deadline),
    extra_signatories: [test_creator],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Close,
    camp_ref,
    tx,
  ) && campaign.mint(
    #"",
    test_vesting_hash,
    #"",
    BurnCampaign { campaign_id: cid },
    test_campaign_policy,
    tx,
  )
}

test fail_close_before_deadline() fail {
  let (_, _, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    mint: from_asset(test_campaign_policy, cid, -1),
    validity_range: interval.after(test_deadline - 10_000),
    extra_signatories: [test_creator],
  }

  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(in_datum),
    Close,
    camp_ref,
    tx,
  )
}

// ------------------------- FEES, STAKING, SINGLE INPUT -------------------------

fn staked_campaign_addr() -> Address {
  address.from_script(test_campaign_policy)
    |> address.with_delegation_key(test_stake_key)
}

fn seed_input() -> Input {
  Input {
    output_reference: seed_ref(),
    output: Output {
      address: address.from_verification_key(test_creator),
      value: from_lovelace(5_000_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// Treasury output tagged with the campaign id, as the fee check requires.
fn fee_output(value) -> Output {
  Output {
    address: address.from_verification_key(test_treasury),
    value,
    datum: InlineDatum(derive_campaign_id(seed_ref())),
    reference_script: None,
  }
}

/// A creation transaction locking `camp_value` at `camp_addr`, with fees paid
/// by `extra_outputs` and the settings reference input (paused or not).
fn mint_with(
  datum: CampaignDatum,
  camp_addr: Address,
  camp_value,
  extra_outputs: List<Output>,
  reference_inputs: List<Input>,
  extra_inputs: List<Input>,
) -> Bool {
  let cid = derive_campaign_id(seed_ref())
  let camp_out = Output {
    address: camp_addr,
    value: camp_value |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [seed_input(), ..extra_inputs],
    reference_inputs,
    outputs: [camp_out, ..extra_outputs],
    mint: from_asset(test_campaign_policy, cid, 1),
  }
  campaign.mint(
    test_settings_policy,
    test_vesting_hash,
    test_stake_key,
    MintCampaign { seed_utxo: seed_ref() },
    test_campaign_policy,
    tx,
  )
}

fn ada_datum() -> CampaignDatum {
  let (_, _, root) = two_leaf_tree()
  base_campaign_datum(root, assets.ada_policy_id, #"", 0)
}

test tiered_fee_matches_merkl_brackets() {
  let tiers = test_settings(False).fee_tiers
  and {
    // 1,000 ADA -> 3% = 30 ADA
    types.tiered_fee(tiers, 1_000_000_000) == 30_000_000,
    // 50,000 ADA -> 3% of 10k + 2.25% of 40k = 300 + 900 = 1,200 ADA
    types.tiered_fee(tiers, 50_000_000_000) == 1_200_000_000,
    // 2M ADA -> 300 + 2,025 + 15,750 + 15,000 = 33,075 ADA
    types.tiered_fee(tiers, 2_000_000_000_000) == 33_075_000_000,
    types.tiered_fee(tiers, 0) == 0,
  }
}

test funding_fee_applies_minimum_and_token_rate() {
  let ps = test_settings(False)
  and {
    // 100 ADA: 3% = 3 ADA, below the 5 ADA minimum
    types.funding_fee(ps, True, 100_000_000) == (5_000_000, 0),
    types.funding_fee(ps, True, 1_000_000_000) == (30_000_000, 0),
    // 1,000,000 token units: 3% in the token plus the 5 ADA minimum
    types.funding_fee(ps, False, 1_000_000) == (5_000_000, 30_000),
    types.funding_fee(ps, True, 0) == (0, 0),
  }
}

test settings_validation_accepts_merkl_brackets() {
  types.validate_protocol_settings(test_settings(False))
}

test settings_validation_rejects_unsorted_brackets() fail {
  types.validate_protocol_settings(
    ProtocolSettings {
      ..test_settings(False),
      fee_tiers: [
        FeeTier { from: 0, bps: 300 },
        FeeTier { from: 100, bps: 200 },
        FeeTier { from: 50, bps: 100 },
      ],
    },
  )
}

test settings_validation_rejects_fee_above_cap() fail {
  types.validate_protocol_settings(
    ProtocolSettings {
      ..test_settings(False),
      fee_tiers: [FeeTier { from: 0, bps: 1_001 }],
    },
  )
}

test settings_validation_rejects_first_bracket_above_zero() fail {
  types.validate_protocol_settings(
    ProtocolSettings {
      ..test_settings(False),
      fee_tiers: [FeeTier { from: 1, bps: 300 }],
    },
  )
}

test success_mint_paying_tiered_fee() {
  // 1,000 ADA campaign pays 30 ADA to the treasury.
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(30_000_000))],
    [settings_ref_input(False)],
    [],
  )
}

test success_mint_paying_minimum_fee() {
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(100_000_000),
    [fee_output(from_lovelace(5_000_000))],
    [settings_ref_input(False)],
    [],
  )
}

test fail_mint_fee_below_bracket() fail {
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(29_999_999))],
    [settings_ref_input(False)],
    [],
  )
}

test fail_mint_fee_output_not_tagged() fail {
  let untagged = Output {
    address: address.from_verification_key(test_treasury),
    value: from_lovelace(30_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [untagged],
    [settings_ref_input(False)],
    [],
  )
}

test fail_mint_without_settings_reference() fail {
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(30_000_000))],
    [],
    [],
  )
}

test fail_mint_when_protocol_paused() fail {
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(30_000_000))],
    [settings_ref_input(True)],
    [],
  )
}

test fail_mint_without_protocol_stake_credential() fail {
  mint_with(
    ada_datum(),
    campaign_script_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(30_000_000))],
    [settings_ref_input(False)],
    [],
  )
}

test fail_mint_while_spending_another_campaign() fail {
  let other_cid = #"0123456789012345678901234567890123456789012345678901234567890123"
  let other = Input {
    output_reference: OutputReference {
      transaction_id: other_cid,
      output_index: 0,
    },
    output: Output {
      address: staked_campaign_addr(),
      value: from_lovelace(10_000_000)
        |> add(test_campaign_policy, other_cid, 1),
      datum: InlineDatum(ada_datum()),
      reference_script: None,
    },
  }
  mint_with(
    ada_datum(),
    staked_campaign_addr(),
    from_lovelace(1_000_000_000),
    [fee_output(from_lovelace(30_000_000))],
    [settings_ref_input(False)],
    [other],
  )
}

test success_mint_token_campaign_fee() {
  let (_, _, root) = two_leaf_tree()
  let datum = base_campaign_datum(root, test_reward_policy, test_reward_name, 0)
  // 1,000,000 tokens: 30,000 tokens (3%) plus the 5 ADA minimum.
  mint_with(
    datum,
    staked_campaign_addr(),
    from_lovelace(3_000_000)
      |> add(test_reward_policy, test_reward_name, 1_000_000),
    [
      fee_output(
        from_lovelace(5_000_000)
          |> add(test_reward_policy, test_reward_name, 30_000),
      ),
    ],
    [settings_ref_input(False)],
    [],
  )
}

test fail_mint_token_campaign_missing_ada_minimum() fail {
  let (_, _, root) = two_leaf_tree()
  let datum = base_campaign_datum(root, test_reward_policy, test_reward_name, 0)
  mint_with(
    datum,
    staked_campaign_addr(),
    from_lovelace(3_000_000)
      |> add(test_reward_policy, test_reward_name, 1_000_000),
    [
      fee_output(
        from_lovelace(1_500_000)
          |> add(test_reward_policy, test_reward_name, 30_000),
      ),
    ],
    [settings_ref_input(False)],
    [],
  )
}

/// Two campaign UTxOs of the same creator, each owing Alice 5 ADA.
fn two_campaign_claim_tx(
  payout: Int,
) -> (Transaction, CampaignDatum, OutputReference) {
  let (_, _, root) = two_leaf_tree()
  let cid_a = derive_campaign_id(seed_ref())
  let cid_b = #"0123456789012345678901234567890123456789012345678901234567890123"
  let datum_a = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let datum_b = CampaignDatum { ..datum_a, campaign_id: cid_b }
  let ref_a = OutputReference { transaction_id: cid_a, output_index: 0 }
  let ref_b = OutputReference { transaction_id: cid_b, output_index: 0 }
  let input_for = fn(r, cid, d) {
    Input {
      output_reference: r,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(d),
        reference_script: None,
      },
    }
  }
  let cont_for = fn(cid, d) {
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(
        CampaignDatum { ..d, claimed_bitmap: #"80", total_claimed: 5_000_000 },
      ),
      reference_script: None,
    }
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [input_for(ref_a, cid_a, datum_a), input_for(ref_b, cid_b, datum_b)],
    outputs: [
      cont_for(cid_a, datum_a),
      cont_for(cid_b, datum_b),
      Output {
        address: address.from_verification_key(test_alice),
        value: from_lovelace(payout),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    extra_signatories: [test_alice],
  }
  (tx, datum_a, ref_a)
}

test fail_claim_two_campaigns_with_one_payout() fail {
  // Without the single-campaign rule, one 5 ADA payout would satisfy both
  // claims and the second 5 ADA would leave the campaigns unaccounted for.
  let (_, l1, _) = two_leaf_tree()
  let (tx, datum_a, ref_a) = two_campaign_claim_tx(5_000_000)
  campaign.spend(
    #"",
    test_vesting_hash,
    #"",
    Some(datum_a),
    Claim {
      index: 0,
      claimant: test_alice,
      amount: 5_000_000,
      proof: [Right(l1)],
    },
    ref_a,
    tx,
  )
}

/// Creator tops a staked 15 ADA campaign up to `cont_lovelace`, with treasury
/// outputs `fee_outputs`.
fn top_up_tx(cont_lovelace: Int, fee_outputs: List<Output>) -> Bool {
  let (_, _, root) = two_leaf_tree()
  let new_root = merkle.hash_leaf(0, test_bob, 25_000_000)
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum = CampaignDatum { ..in_datum, merkle_root: new_root }
  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in = Input {
    output_reference: camp_ref,
    output: Output {
      address: staked_campaign_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(in_datum),
      reference_script: None,
    },
  }
  let cont_out = Output {
    address: staked_campaign_addr(),
    value: from_lovelace(cont_lovelace) |> add(test_campaign_policy, cid, 1),
    datum: InlineDatum(out_datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [camp_in],
    reference_inputs: [settings_ref_input(False)],
    outputs: [cont_out, ..fee_outputs],
    extra_signatories: [test_creator],
  }
  campaign.spend(
    test_settings_policy,
    test_vesting_hash,
    test_stake_key,
    Some(in_datum),
    UpdateRoot { new_merkle_root: new_root, reset_bitmap: False },
    camp_ref,
    tx,
  )
}

test success_update_root_without_top_up_is_fee_free() {
  top_up_tx(15_000_000, [])
}

test success_top_up_paying_fee() {
  // +1,000 ADA top-up pays 30 ADA.
  top_up_tx(1_015_000_000, [fee_output(from_lovelace(30_000_000))])
}

test fail_top_up_without_fee() fail {
  top_up_tx(1_015_000_000, [])
}
