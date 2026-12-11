//// RewardRail Linear Vesting spending validator.
//// Thin Plutus V3 wrapper around `input-output-hk/contracts-library-aiken`'s
//// `contracts_library/vesting/linear` module. Campaigns with
//// `vesting_duration_ms > 0` route claimed rewards into this validator.

use aiken/interval
use cardano/address.{VerificationKey}
use cardano/assets.{from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/vesting/linear.{validate_cancel, validate_claim}
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator reward_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

test success_reward_vesting_partial_claim() {
  let vesting_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  let beneficiary = #"22222222222222222222222222222222222222222222222222222222"
  let locker = #"11111111111111111111111111111111111111111111111111111111"
  let start = 1_000_000
  let end = 2_000_000
  let now = 1_500_000

  let datum =
    VestingDatum {
      beneficiary: VerificationKey(beneficiary),
      locker: VerificationKey(locker),
      vesting: [VestedAsset { policy: assets.ada_policy_id, name: #"", total: 10_000_000 }],
      start_time: start,
      end_time: end,
      recovery_time: 3_000_000,
    }
  let own_ref =
    OutputReference {
      transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
      output_index: 0,
    }
  let script_addr = address.from_script(vesting_hash)
  let in_utxo =
    Input {
      output_reference: own_ref,
      output: Output {
        address: script_addr,
        value: from_lovelace(10_000_000),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    }
  // At 50% elapsed, 5 ADA must remain locked in continuation.
  let cont_out =
    Output {
      address: script_addr,
      value: from_lovelace(5_000_000),
      datum: InlineDatum(datum),
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [in_utxo],
      outputs: [cont_out],
      validity_range: interval.after(now),
      extra_signatories: [beneficiary],
    }

  reward_vesting.spend(Some(datum), Claim, own_ref, tx)
}
