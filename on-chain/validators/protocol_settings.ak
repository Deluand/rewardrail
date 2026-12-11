//// RewardRail Protocol Settings multivalidator.
//// Thin Plutus V3 wrapper around `input-output-hk/contracts-library-aiken`'s
//// `contracts_library/settings/reference` module, authenticating a single
//// reference UTxO holding `ProtocolSettings` (fee_bps, fee_collector, paused).

use cardano/address.{Credential}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference.{reference_mint, reference_spend}
use contracts_library/settings/types.{
  MintRedeemer, SettingsDatum, SpendRedeemer,
} as cl_settings_types
use rewardrail/types.{settings_token_name, validate_protocol_settings}

validator protocol_settings(
  seed_utxo: OutputReference,
  propose_auth: Credential,
  apply_auth: Credential,
  apply_delay: Int,
) {
  spend(
    datum: Option<SettingsDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    reference_spend(
      propose_auth,
      apply_auth,
      apply_delay,
      datum,
      redeemer,
      own_ref,
      self,
      validate_protocol_settings,
    )
  }

  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    reference_mint(
      seed_utxo,
      apply_auth,
      settings_token_name,
      redeemer,
      own_policy,
      self,
      validate_protocol_settings,
    )
  }

  else(_) {
    fail
  }
}
