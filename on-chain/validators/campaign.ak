//// RewardRail Campaign multivalidator (`mint` + `spend`).
////
//// - `mint`: One-shot thread NFT (`campaign_id = derive_campaign_id(seed_utxo)`)
////   guaranteeing each campaign UTxO is unique and initialized with a clean
////   `CampaignDatum`, plus `BurnCampaign` on campaign closure.
//// - `spend`:
////   - `Claim`: Verifies `blake2b_256` Merkle proof, enforces bitmap
////     anti-double-claim, checks optional `ContractsLibrary` `ProtocolSettings`
////     pause flag, preserves remaining campaign funds & thread NFT, and pays
////     either directly to `claimant` or into `ContractsLibrary` `reward_vesting`.
////   - `UpdateRoot`: Creator publishes a new Merkle root (and may top up funds
////     or reset the bitmap for a new epoch).
////   - `Close`: Creator burns the thread NFT and reclaims remaining rewards
////     strictly after `deadline`.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite, is_entirely_after}
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as cl_settings_types
use contracts_library/settings/utils as settings_utils
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as cl_vesting_types
use rewardrail/bitmap
use rewardrail/merkle.{Left, Right}
use rewardrail/types.{
  BurnCampaign, CampaignDatum, CampaignMintRedeemer, CampaignSpendRedeemer,
  Claim, Close, MintCampaign, ProtocolSettings, UpdateRoot, derive_campaign_id,
  settings_token_name,
}

validator campaign(settings_policy: PolicyId, vesting_script_hash: ScriptHash) {
  mint(redeemer: CampaignMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    let Transaction { inputs, outputs, mint, .. } = tx
    expect [Pair(asset_name, qty)] =
      mint
        |> assets.tokens(own_policy)
        |> dict.to_pairs()

    when redeemer is {
      MintCampaign { seed_utxo } -> {
        let expected_id = derive_campaign_id(seed_utxo)
        // One-shot uniqueness: `seed_utxo` must be consumed in this tx.
        expect Some(_) = find_input(inputs, seed_utxo)
        expect asset_name == expected_id && qty == 1

        // Thread NFT must land in an output at this script's address with a
        // valid initial inline `CampaignDatum`.
        expect Some(campaign_out) =
          list.find(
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

    let input_reward_qty =
      assets.quantity_of(
        own_input.output.value,
        datum.reward_policy,
        datum.reward_asset_name,
      )
    let input_lovelace = assets.lovelace_of(own_input.output.value)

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
        let expected_datum =
          CampaignDatum {
            ..datum,
            claimed_bitmap: bitmap.set_claimed(datum.claimed_bitmap, index),
            total_claimed: datum.total_claimed + amount,
          }
        expect
          valid_continuation(
            tx.outputs,
            own_input.output.address,
            own_policy,
            datum.campaign_id,
            expected_datum,
            datum.reward_policy,
            datum.reward_asset_name,
            input_reward_qty - amount,
            if datum.reward_policy == assets.ada_policy_id {
              input_lovelace - amount
            } else {
              input_lovelace
            },
          )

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

        let expected_datum =
          CampaignDatum {
            ..datum,
            merkle_root: new_merkle_root,
            claimed_bitmap: if reset_bitmap {
              #""
            } else {
              datum.claimed_bitmap
            },
          }
        valid_continuation(
          tx.outputs,
          own_input.output.address,
          own_policy,
          datum.campaign_id,
          expected_datum,
          datum.reward_policy,
          datum.reward_asset_name,
          input_reward_qty,
          input_lovelace,
        )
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

/// If `settings_policy` is configured (non-empty), read `ProtocolSettings` from
/// the `ContractsLibrary` settings reference input and ensure `!paused`.
fn check_not_paused(tx: Transaction, settings_policy: PolicyId) -> Bool {
  if settings_policy == #"" {
    True
  } else {
    let settings_datum =
      settings_utils.get_settings_datum(
        tx,
        settings_policy,
        settings_token_name,
      )
    expect ps: ProtocolSettings = settings_datum.current
    !ps.paused
  }
}

/// Verify the continuing campaign output at `own_address` carrying the thread
/// NFT, exact updated inline `CampaignDatum`, and sufficient remaining funds.
fn valid_continuation(
  outputs: List<Output>,
  own_address: Address,
  own_policy: PolicyId,
  campaign_id: ByteArray,
  expected_datum: CampaignDatum,
  reward_policy: PolicyId,
  reward_asset_name: AssetName,
  min_reward_qty: Int,
  min_lovelace: Int,
) -> Bool {
  let matching =
    list.filter(
      outputs,
      fn(out) {
        out.address == own_address && assets.quantity_of(
          out.value,
          own_policy,
          campaign_id,
        ) == 1
      },
    )
  expect [cont] = matching
  expect cont.reference_script == None
  expect InlineDatum(raw_datum) = cont.datum
  expect cont_datum: CampaignDatum = raw_datum

  let reward_ok =
    assets.quantity_of(cont.value, reward_policy, reward_asset_name) >= min_reward_qty
  let lovelace_ok = assets.lovelace_of(cont.value) >= min_lovelace

  cont_datum == expected_datum && reward_ok && lovelace_ok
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
  let total_paid =
    list.foldl(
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
  let expected_bundle =
    [VestedAsset { policy: reward_policy, name: reward_asset_name, total: amount }]

  list.any(
    outputs,
    fn(out) {
      if
      out.address.payment_credential == Script(vesting_script_hash) && assets.quantity_of(
        out.value,
        reward_policy,
        reward_asset_name,
      ) >= amount && out.reference_script == None{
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
  let ps =
    ProtocolSettings {
      fee_bps: 50,
      fee_collector: test_creator,
      paused,
    }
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

  let seed_in =
    Input {
      output_reference: sref,
      output: Output {
        address: address.from_verification_key(test_creator),
        value: from_lovelace(50_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let camp_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_in],
      outputs: [camp_out],
      mint: from_asset(test_campaign_policy, cid, 1),
    }

  campaign.mint(
    #"",
    test_vesting_hash,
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

  let camp_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [],
      outputs: [camp_out],
      mint: from_asset(test_campaign_policy, cid, 1),
    }

  campaign.mint(
    #"",
    test_vesting_hash,
    MintCampaign { seed_utxo: sref },
    test_campaign_policy,
    tx,
  )
}

test fail_mint_campaign_nonzero_bitmap() fail {
  let (_, _, root) = two_leaf_tree()
  let sref = seed_ref()
  let cid = derive_campaign_id(sref)
  let bad_datum =
    CampaignDatum {
      ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
      claimed_bitmap: #"80",
    }

  let seed_in =
    Input {
      output_reference: sref,
      output: Output {
        address: address.from_verification_key(test_creator),
        value: from_lovelace(50_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let camp_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(bad_datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [seed_in],
      outputs: [camp_out],
      mint: from_asset(test_campaign_policy, cid, 1),
    }

  campaign.mint(
    #"",
    test_vesting_hash,
    MintCampaign { seed_utxo: sref },
    test_campaign_policy,
    tx,
  )
}

test success_claim_ada_instant() {
  let (_, l1, root) = two_leaf_tree()
  let cid = derive_campaign_id(seed_ref())
  let in_datum = base_campaign_datum(root, assets.ada_policy_id, #"", 0)
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let in_datum =
    base_campaign_datum(root, test_reward_policy, test_reward_name, 0)
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"40",
      total_claimed: 10_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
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
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(2_000_000)
        |> add(test_campaign_policy, cid, 1)
        |> add(test_reward_policy, test_reward_name, 90_000_000),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let bob_out =
    Output {
      address: address.from_verification_key(test_bob),
      value: from_lovelace(2_000_000)
        |> add(test_reward_policy, test_reward_name, 10_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, bob_out],
      extra_signatories: [test_bob],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let in_datum =
    CampaignDatum {
      ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(10_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(
        CampaignDatum { ..in_datum, total_claimed: 10_000_000 },
      ),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 9_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(11_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(9_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_bob],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  // Only returns 10 ADA instead of 15 ADA!
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(10_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      reference_inputs: [settings_ref_input(False)],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    test_settings_policy,
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      reference_inputs: [settings_ref_input(True)],
      outputs: [cont_out, alice_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    test_settings_policy,
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let vesting_datum =
    VestingDatum {
      beneficiary: VerificationKey(test_alice),
      locker: VerificationKey(test_creator),
      vesting: [
        VestedAsset {
          policy: assets.ada_policy_id,
          name: #"",
          total: 5_000_000,
        },
      ],
      start_time: now,
      end_time: now + duration,
      recovery_time: now + duration + 86_400_000,
    }
  let vesting_out =
    Output {
      address: address.from_script(test_vesting_hash),
      value: from_lovelace(5_000_000),
      datum: InlineDatum(vesting_datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, vesting_out],
      validity_range: interval.after(now),
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let out_datum =
    CampaignDatum {
      ..in_datum,
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(20_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  // Tries to pay directly to Alice instead of vesting_script_hash!
  let alice_out =
    Output {
      address: address.from_verification_key(test_alice),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out, alice_out],
      validity_range: interval.after(now),
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let in_datum =
    CampaignDatum {
      ..base_campaign_datum(root, assets.ada_policy_id, #"", 0),
      claimed_bitmap: #"80",
      total_claimed: 5_000_000,
    }
  let out_datum =
    CampaignDatum { ..in_datum, merkle_root: new_root, claimed_bitmap: #"" }

  let camp_ref = OutputReference { transaction_id: cid, output_index: 0 }
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(30_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out],
      extra_signatories: [test_creator],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let cont_out =
    Output {
      address: campaign_script_addr(),
      value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
      datum: InlineDatum(out_datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      outputs: [cont_out],
      extra_signatories: [test_alice],
    }

  campaign.spend(
    #"",
    test_vesting_hash,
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
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      mint: from_asset(test_campaign_policy, cid, -1),
      validity_range: interval.entirely_after(test_deadline),
      extra_signatories: [test_creator],
    }

  campaign.spend(#"", test_vesting_hash, Some(in_datum), Close, camp_ref, tx) && campaign.mint(
    #"",
    test_vesting_hash,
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
  let camp_in =
    Input {
      output_reference: camp_ref,
      output: Output {
        address: campaign_script_addr(),
        value: from_lovelace(15_000_000) |> add(test_campaign_policy, cid, 1),
        datum: InlineDatum(in_datum),
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [camp_in],
      mint: from_asset(test_campaign_policy, cid, -1),
      validity_range: interval.after(test_deadline - 10_000),
      extra_signatories: [test_creator],
    }

  campaign.spend(#"", test_vesting_hash, Some(in_datum), Close, camp_ref, tx)
}
