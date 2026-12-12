import {
  applyParamsToScript,
  BuiltinByteString,
  BuiltTx,
  ConStr,
  deserializeAddress,
  deserializeDatum,
  guard,
  IFetcher,
  Integer,
  ISubmitter,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  minCoin,
  NetworkInput,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  TxPart,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  decodeSettingsDatum,
  defaultProtocolSettings,
  encodeSettingsDatum,
  FundingFee,
  fundingFee,
  ProtocolSettings,
  SettingsDatum,
  validateProtocolSettings,
} from "./fees.js";
import {
  deriveCampaignId,
  hashLeaf,
  isClaimed,
  MAX_CLAIM_INDEX,
  ProofStep,
  setClaimed,
  verifyProof,
} from "./merkle.js";

// Core, framework-agnostic bindings for RewardRail. This module has no
// Node-only dependencies (no `fs`), so it is safe to import in both the
// Next.js frontend and Node scripts.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Fallback `coinsPerUTxOByte` (lovelace per byte) used for min-ADA math when
 * the provider cannot serve protocol parameters. Mainnet/Preprod value since
 * Babbage.
 */
export const DEFAULT_COINS_PER_UTXO_SIZE = 4310;

/** Most recipients a campaign can have: one bitmap bit per Merkle leaf index. */
export const MAX_RECIPIENTS = MAX_CLAIM_INDEX + 1;

/** Largest integer a datum field may hold, used to size worst-case datums. */
const MAX_DATUM_INT = 2n ** 63n - 1n;

/** Default recovery grace period after vesting ends (30 days in ms). */
export const DEFAULT_VESTING_RECOVERY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/** Shape of the CIP-57 blueprint produced by `aiken build`. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Compiled validator codes extracted from the RewardRail blueprint. */
export type RewardRailValidators = {
  campaignMint: string;
  campaignSpend: string;
  rewardVesting: string;
  protocolSettingsMint: string;
  protocolSettingsSpend: string;
};

/** On-chain state of a RewardRail campaign UTxO (mirrors `CampaignDatum`). */
export type CampaignDatum = {
  campaignId: string;
  creator: string;
  rewardPolicy: string;
  rewardAssetName: string;
  merkleRoot: string;
  claimedBitmap: string;
  totalClaimed: bigint;
  deadline: bigint;
  vestingDurationMs: bigint;
};

/** Parameterised scripts and derived addresses/hashes for RewardRail. */
export type RewardRailScripts = {
  campaignScript: string;
  campaignPolicyId: string;
  /** Campaign script address, delegated to `stakeKeyHash` when set. */
  campaignAddress: string;
  vestingScript: string;
  vestingScriptHash: string;
  vestingAddress: string;
  /** `""` when the deployment has no settings. */
  settingsPolicyId: string;
  /** `""` when the deployment has no settings. */
  settingsScript: string;
  /** `""` when the deployment has no settings. */
  settingsAddress: string;
  /** Unit of the settings NFT (`""` when the deployment has no settings). */
  settingsUnit: string;
  /** Staking key campaign UTxOs delegate with (`""` = none). */
  stakeKeyHash: string;
};

/** Asset name of the settings NFT (`REWARDRAIL_SETTINGS`), hex. */
export const SETTINGS_TOKEN_NAME_HEX = Array.from(new TextEncoder().encode("REWARDRAIL_SETTINGS"))
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");

/** Parameters of a `protocol_settings` instance (they fix its policy ID). */
export type SettingsDeployment = {
  /** One-shot UTxO consumed when the settings NFT was minted. */
  seedTxHash: string;
  seedOutputIndex: number;
  /** Payment key hash that may propose and apply settings changes. */
  adminKeyHash: string;
  /** Minimum ms between proposing and applying a change (governance timelock). */
  applyDelayMs: bigint;
};

/** Everything that identifies one RewardRail deployment on a network. */
export type RewardRailDeployment = {
  /** `null` disables fees and pause (local tests). */
  settings: SettingsDeployment | null;
  /** Staking key campaign UTxOs delegate with (`""` = none). */
  stakeKeyHash: string;
};

/** Live settings UTxO and its decoded datum. */
export type SettingsState = { utxo: UTxO; datum: SettingsDatum };

export type RewardRailProvider = IFetcher & ISubmitter;

export type RewardRailContractInput = {
  provider: RewardRailProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /**
   * Which deployment to talk to. Defaults to no settings and no staking key
   * (no fees, no pause), as on a fresh local devnet.
   */
  deployment?: RewardRailDeployment;
  /** Optional explicit validators (defaults to bundled blueprint). */
  validators?: RewardRailValidators;
};

export type CreateCampaignParams = {
  /** 32-byte hex `blake2b_256` Merkle root. */
  merkleRoot: string;
  /** Total reward amount to lock in base units (lovelace for ADA, or native token units). */
  rewardAmount: bigint;
  /** Reward asset policy ID (`""` for ADA/lovelace). */
  rewardPolicy?: string;
  /** Reward asset name in hex (`""` for ADA/lovelace). */
  rewardAssetName?: string;
  /** POSIX ms deadline after which creator can close & reclaim remaining rewards. */
  deadline: bigint;
  /** Linear vesting duration in ms (`0n` = instant payout; `> 0n` = ContractsLibrary vesting). */
  vestingDurationMs?: bigint;
  /**
   * Optional override for the min-ADA reserve kept in the campaign UTxO on
   * top of the rewards. Defaults to `estimateReserve()`: the min-ADA the
   * campaign output needs in its largest possible state (full claim bitmap),
   * so the last claim can always leave a valid continuing output. The reserve
   * returns to the creator on `Close`.
   */
  minAdaLovelace?: bigint;
};

export type ClaimRewardParams = {
  /** Current on-chain UTxO of the campaign. */
  campaignUtxo: UTxO;
  /** Zero-based leaf index (and bit position in `claimedBitmap`). */
  index: number;
  /** Allocated reward amount in base units. */
  amount: bigint;
  /** Merkle inclusion proof for `(index, claimantVkh, amount)`. */
  proof: ProofStep[];
  /** Optional recipient address (defaults to the connected wallet's change address). */
  claimantAddress?: string;
  /** Optional settings reference UTxO; fetched automatically when omitted. */
  settingsRefUtxo?: UTxO;
  /** Required when `vestingDurationMs > 0n`: POSIX ms timestamp for `start_time` (defaults to `Date.now() - 10_000`). */
  nowMs?: bigint;
};

export type UpdateRootParams = {
  campaignUtxo: UTxO;
  newMerkleRoot: string;
  resetBitmap?: boolean;
  /** Optional extra reward units to top up the campaign simultaneously. */
  topUpAmount?: bigint;
};

export type CampaignOnChain = {
  utxo: UTxO;
  datum: CampaignDatum;
  /**
   * Reward units still payable to claimants. For ADA campaigns this excludes
   * the min-ADA reserve the campaign UTxO must keep (`reserveLovelace`).
   */
  remainingReward: bigint;
  /** Total lovelace locked in the campaign UTxO (rewards + reserve for ADA campaigns). */
  lovelace: bigint;
  /** Min-ADA reserve held back from claims; returned to the creator on `Close`. */
  reserveLovelace: bigint;
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

export function getRewardRailValidators(
  blueprint: Blueprint,
): RewardRailValidators {
  return {
    campaignMint: findValidator(blueprint, "campaign.mint"),
    campaignSpend: findValidator(blueprint, "campaign.spend"),
    rewardVesting: findValidator(blueprint, "reward_vesting.spend"),
    protocolSettingsMint: findValidator(blueprint, "protocol_settings.mint"),
    protocolSettingsSpend: findValidator(blueprint, "protocol_settings.spend"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledValidators(): RewardRailValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` explicitly.",
    );
  }
  return getRewardRailValidators(bundledBlueprint);
}

/** Encode a `CampaignDatum` into Mesh Plutus Data (`Constr 0`). */
export function encodeCampaignDatum(d: CampaignDatum) {
  return mConStr0([
    d.campaignId,
    d.creator,
    d.rewardPolicy,
    d.rewardAssetName,
    d.merkleRoot,
    d.claimedBitmap,
    d.totalClaimed,
    d.deadline,
    d.vestingDurationMs,
  ]);
}

/** Decode an inline Plutus Data CBOR hex string into a `CampaignDatum`. */
export function decodeCampaignDatum(plutusDataHex: string): CampaignDatum {
  const constr = deserializeDatum<ConStr>(plutusDataHex);
  const f = constr.fields;
  if (!Array.isArray(f) || f.length !== 9) {
    throw new Error(`Invalid CampaignDatum: expected 9 fields, got ${f?.length}`);
  }
  return {
    campaignId: (f[0] as BuiltinByteString).bytes,
    creator: (f[1] as BuiltinByteString).bytes,
    rewardPolicy: (f[2] as BuiltinByteString).bytes,
    rewardAssetName: (f[3] as BuiltinByteString).bytes,
    merkleRoot: (f[4] as BuiltinByteString).bytes,
    claimedBitmap: (f[5] as BuiltinByteString).bytes,
    totalClaimed: BigInt((f[6] as Integer).int),
    deadline: BigInt((f[7] as Integer).int),
    vestingDurationMs: BigInt((f[8] as Integer).int),
  };
}

/** Encode a `ContractsLibrary` `VestingDatum` into Mesh Plutus Data. */
export function encodeVestingDatum(params: {
  beneficiaryVkh: string;
  lockerVkh: string;
  rewardPolicy: string;
  rewardAssetName: string;
  total: bigint;
  startTimeMs: bigint;
  endTimeMs: bigint;
  recoveryTimeMs: bigint;
}) {
  return mConStr0([
    mConStr0([params.beneficiaryVkh]), // VerificationKey(beneficiary)
    mConStr0([params.lockerVkh]), // VerificationKey(locker)
    [
      mConStr0([
        params.rewardPolicy,
        params.rewardAssetName,
        params.total,
      ]),
    ],
    params.startTimeMs,
    params.endTimeMs,
    params.recoveryTimeMs,
  ]);
}

/** Extract the 28-byte payment verification key hash from a bech32 address. */
export function addressToPaymentVkh(bech32Address: string): string {
  const { pubKeyHash } = deserializeAddress(bech32Address);
  if (!pubKeyHash || pubKeyHash.length !== 56) {
    throw new Error(`Address has no 28-byte payment key hash: ${bech32Address}`);
  }
  return pubKeyHash;
}

function getUtxoAssetQuantity(
  utxo: UTxO,
  policy: string,
  assetNameHex: string,
): bigint {
  const unit = policy === "" ? "lovelace" : policy + assetNameHex;
  const entry = utxo.output.amount.find((a) => a.unit === unit);
  return entry ? BigInt(entry.quantity) : 0n;
}

export class RewardRailContract {
  private readonly provider: RewardRailProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly validators: RewardRailValidators;
  private readonly deployment: RewardRailDeployment;

  constructor(input: RewardRailContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.deployment = input.deployment ?? { settings: null, stakeKeyHash: "" };
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
    this.validators = input.validators ?? getBundledValidators();
  }

  /**
   * Derive the parameterised campaign script, policy ID, script address, and
   * `ContractsLibrary` linear vesting script hash/address. Pure — no network
   * or wallet access needed.
   */
  getScripts(): RewardRailScripts {
    const vestingScript = this.validators.rewardVesting;
    const vestingScriptHash = resolveScriptHash(
      vestingScript,
      LANGUAGE_VERSION,
    );
    const vestingAddress = this.builder.scriptAddress({
      code: vestingScript,
      version: LANGUAGE_VERSION,
    });

    const settings = this.settingsScripts(this.deployment.settings);
    const stakeKeyHash = this.deployment.stakeKeyHash;

    const campaignScript = applyParamsToScript(this.validators.campaignMint, [
      settings.settingsPolicyId,
      vestingScriptHash,
      stakeKeyHash,
    ]);
    const campaignPolicyId = resolveScriptHash(
      campaignScript,
      LANGUAGE_VERSION,
    );
    const campaignAddress = this.builder.scriptAddress(
      { code: campaignScript, version: LANGUAGE_VERSION },
      stakeKeyHash === "" ? undefined : { type: "KEY", value: stakeKeyHash },
    );

    return {
      campaignScript,
      campaignPolicyId,
      campaignAddress,
      vestingScript,
      vestingScriptHash,
      vestingAddress,
      ...settings,
      stakeKeyHash,
    };
  }

  /** The `protocol_settings` script, policy and address for a deployment. */
  private settingsScripts(d: SettingsDeployment | null) {
    if (d === null) {
      return { settingsScript: "", settingsPolicyId: "", settingsAddress: "", settingsUnit: "" };
    }
    const adminCredential = mConStr0([d.adminKeyHash]); // VerificationKey(admin)
    const settingsScript = applyParamsToScript(this.validators.protocolSettingsMint, [
      mConStr0([d.seedTxHash, d.seedOutputIndex]),
      adminCredential,
      adminCredential,
      d.applyDelayMs,
    ]);
    const settingsPolicyId = resolveScriptHash(settingsScript, LANGUAGE_VERSION);
    const settingsAddress = this.builder.scriptAddress({
      code: settingsScript,
      version: LANGUAGE_VERSION,
    });
    return {
      settingsScript,
      settingsPolicyId,
      settingsAddress,
      settingsUnit: settingsPolicyId + SETTINGS_TOKEN_NAME_HEX,
    };
  }

  /** The live settings UTxO, or `null` when the deployment has no settings. */
  getSettings = async (): Promise<SettingsState | null> => {
    const { settingsAddress, settingsUnit } = this.getScripts();
    if (settingsUnit === "") return null;
    const utxos = await this.provider.fetchAddressUTxOs(settingsAddress, settingsUnit);
    const utxo = utxos.find(
      (u) =>
        u.output.plutusData !== undefined &&
        u.output.amount.some((a) => a.unit === settingsUnit && a.quantity === "1"),
    );
    if (!utxo) {
      throw new Error(
        "Protocol settings UTxO not found on chain. Check the deployment configuration.",
      );
    }
    return { utxo, datum: decodeSettingsDatum(utxo.output.plutusData!) };
  };

  /** Fee the treasury receives when `amount` reward units are added to a campaign. */
  quoteFee = async (
    amount: bigint,
    rewardPolicy = "",
  ): Promise<{ fee: FundingFee; settings: ProtocolSettings } | null> => {
    const state = await this.getSettings();
    if (state === null) return null;
    return {
      fee: fundingFee(state.datum.current, rewardPolicy === "", amount),
      settings: state.datum.current,
    };
  };

  /**
   * Fee parts for a funding: the settings reference input and a treasury
   * output tagged with the campaign id (the validator only counts tagged
   * outputs). Throws if the protocol is paused. Empty without settings.
   */
  private async feeParts(
    campaignId: string,
    rewardPolicy: string,
    rewardAssetName: string,
    amount: bigint,
    settingsRefUtxo?: UTxO,
  ): Promise<{ parts: TxPart[]; fee: FundingFee }> {
    const state = settingsRefUtxo
      ? { utxo: settingsRefUtxo, datum: decodeSettingsDatum(settingsRefUtxo.output.plutusData!) }
      : await this.getSettings();
    if (state === null) return { parts: [], fee: { lovelace: 0n, token: 0n } };
    const settings = state.datum.current;
    if (settings.paused) {
      throw new Error("RewardRail is paused by its governance settings. Try again later.");
    }
    const parts: TxPart[] = [referenceInput({ utxo: state.utxo })];
    const fee = fundingFee(settings, rewardPolicy === "", amount);
    if (fee.lovelace > 0n || fee.token > 0n) {
      const value: Record<string, bigint> = { lovelace: fee.lovelace };
      if (fee.token > 0n) value[rewardPolicy + rewardAssetName] = fee.token;
      const address = this.keyAddress(settings.feeCollector);
      const datum = { type: "inline" as const, data: campaignId };
      const minLovelace = minCoin(output({ address, value: { ...value, lovelace: 1n }, datum }), {
        coinsPerUtxoSize: await this.coinsPerUtxoSize(),
      });
      if (value.lovelace! < minLovelace) value.lovelace = minLovelace;
      parts.push(output({ address, value, datum, label: "protocolFee" }));
    }
    return { parts, fee };
  }

  /** Enterprise address of a payment key hash on the builder's network. */
  private keyAddress(keyHash: string): string {
    const networkId = this.getScripts().vestingAddress.startsWith("addr_test") ? 0 : 1;
    return serializeAddressObj(pubKeyAddress(keyHash), networkId);
  }

  private coinsPerUtxoSizeCache?: Promise<number>;

  /** `coinsPerUTxOByte` from the provider's latest protocol parameters (cached). */
  private coinsPerUtxoSize(): Promise<number> {
    this.coinsPerUtxoSizeCache ??= (async () => {
      try {
        const params = await this.provider.fetchProtocolParameters(Number.NaN);
        const value = Number(params?.coinsPerUtxoSize);
        return Number.isFinite(value) && value > 0 ? value : DEFAULT_COINS_PER_UTXO_SIZE;
      } catch {
        return DEFAULT_COINS_PER_UTXO_SIZE;
      }
    })();
    return this.coinsPerUtxoSizeCache;
  }

  /** Min-ADA (lovelace) required by a campaign output with this value and datum. */
  private async campaignOutputMinLovelace(
    value: Record<string, bigint>,
    datum: CampaignDatum,
  ): Promise<bigint> {
    const { campaignAddress } = this.getScripts();
    const part = output({
      address: campaignAddress,
      value: { ...value, lovelace: 1n },
      datum: { type: "inline", data: encodeCampaignDatum(datum) },
    });
    return minCoin(part, { coinsPerUtxoSize: await this.coinsPerUtxoSize() });
  }

  /**
   * Min-ADA reserve for a campaign: the lovelace its UTxO needs in the largest
   * state it can reach (full bitmap for `MAX_RECIPIENTS`, maximal integers).
   * Locking it on top of the rewards guarantees every claim, including the
   * last one, leaves a valid continuing output. Returned on `Close`.
   */
  estimateReserve = async (
    opts: { rewardPolicy?: string; rewardAssetName?: string } = {},
  ): Promise<bigint> => {
    const rewardPolicy = opts.rewardPolicy ?? "";
    const rewardAssetName = opts.rewardAssetName ?? "";
    const { campaignPolicyId } = this.getScripts();
    const worstCase: CampaignDatum = {
      campaignId: "00".repeat(32),
      creator: "00".repeat(28),
      rewardPolicy,
      rewardAssetName,
      merkleRoot: "00".repeat(32),
      claimedBitmap: "ff".repeat(Math.ceil(MAX_RECIPIENTS / 8)),
      totalClaimed: MAX_DATUM_INT,
      deadline: MAX_DATUM_INT,
      vestingDurationMs: MAX_DATUM_INT,
    };
    const value: Record<string, bigint> = { [campaignPolicyId + worstCase.campaignId]: 1n };
    if (rewardPolicy !== "") value[rewardPolicy + rewardAssetName] = MAX_DATUM_INT;
    return this.campaignOutputMinLovelace(value, worstCase);
  };

  /**
   * Create and fund a new RewardRail campaign.
   * Mints a one-shot thread NFT (`campaign_id`) and locks the reward funds +
   * initial `CampaignDatum` at the campaign script address.
   */
  createCampaign = async (
    params: CreateCampaignParams,
  ): Promise<{
    builtTx: BuiltTx;
    campaignId: string;
    datum: CampaignDatum;
    /** Min-ADA reserve locked on top of the rewards (returned on `Close`). */
    reserveLovelace: bigint;
    /** Protocol fee paid to the treasury (zero without settings). */
    fee: FundingFee;
  }> => {
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const creatorVkh = addressToPaymentVkh(changeAddress);
    const rewardPolicy = params.rewardPolicy ?? "";
    const rewardAssetName = params.rewardAssetName ?? "";
    const vestingDurationMs = params.vestingDurationMs ?? 0n;
    const campaignId = deriveCampaignId(seed.txHash, seed.outputIndex);

    const { campaignScript, campaignPolicyId, campaignAddress } =
      this.getScripts();
    const threadUnit = campaignPolicyId + campaignId;

    const datum: CampaignDatum = {
      campaignId,
      creator: creatorVkh,
      rewardPolicy,
      rewardAssetName,
      merkleRoot: params.merkleRoot.toLowerCase(),
      claimedBitmap: "",
      totalClaimed: 0n,
      deadline: params.deadline,
      vestingDurationMs,
    };

    const reserveLovelace =
      params.minAdaLovelace ??
      (await this.estimateReserve({ rewardPolicy, rewardAssetName }));

    const lockedValue: Record<string, bigint> =
      rewardPolicy === ""
        ? { lovelace: params.rewardAmount + reserveLovelace, [threadUnit]: 1n }
        : {
            lovelace: reserveLovelace,
            [rewardPolicy + rewardAssetName]: params.rewardAmount,
            [threadUnit]: 1n,
          };

    // The fee applies to the reward units locked (for ADA campaigns that
    // includes the min-ADA reserve), exactly what the validator measures.
    const lockedReward =
      rewardPolicy === "" ? lockedValue.lovelace! : params.rewardAmount;
    const { parts: feeParts, fee } = await this.feeParts(
      campaignId,
      rewardPolicy,
      rewardAssetName,
      lockedReward,
    );

    const builtTx = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: campaignScript, version: LANGUAGE_VERSION },
          redeemer: {
            data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]),
          },
          assets: { [campaignId]: 1n },
        }),
        output({
          address: campaignAddress,
          value: lockedValue,
          datum: { type: "inline", data: encodeCampaignDatum(datum) },
          label: "campaign",
        }),
        ...feeParts,
      ],
      { payer: this.wallet },
    );

    return { builtTx, campaignId, datum, reserveLovelace, fee };
  };

  /**
   * Claim allocated rewards from a campaign UTxO using a `blake2b_256` Merkle
   * inclusion proof. Enforces anti-double-claim via bitmap and routes funds
   * either directly to the claimant or into `ContractsLibrary` `reward_vesting`.
   */
  claimReward = async (params: ClaimRewardParams): Promise<BuiltTx> => {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const recipientAddr = params.claimantAddress ?? changeAddress;
    const claimantVkh = addressToPaymentVkh(recipientAddr);

    if (!params.campaignUtxo.output.plutusData) {
      throw new Error("Campaign UTxO is missing inline CampaignDatum");
    }
    const datum = decodeCampaignDatum(params.campaignUtxo.output.plutusData);

    // Fail fast off-chain before spending fees/evaluation.
    if (isClaimed(datum.claimedBitmap, params.index)) {
      throw new Error(`Reward index ${params.index} has already been claimed`);
    }
    const leaf = hashLeaf(params.index, claimantVkh, params.amount);
    if (!verifyProof(leaf, params.proof, datum.merkleRoot)) {
      throw new Error("Invalid Merkle inclusion proof for this claimant/amount");
    }

    const { campaignScript, campaignPolicyId, campaignAddress, vestingAddress } =
      this.getScripts();
    const threadUnit = campaignPolicyId + datum.campaignId;

    const currentLovelace = getUtxoAssetQuantity(params.campaignUtxo, "", "");
    const currentReward = getUtxoAssetQuantity(
      params.campaignUtxo,
      datum.rewardPolicy,
      datum.rewardAssetName,
    );
    if (currentReward < params.amount) {
      throw new Error(
        `Campaign UTxO has insufficient reward balance (${currentReward} < ${params.amount})`,
      );
    }

    const updatedDatum: CampaignDatum = {
      ...datum,
      claimedBitmap: setClaimed(datum.claimedBitmap, params.index),
      totalClaimed: datum.totalClaimed + params.amount,
    };

    const remainingReward = currentReward - params.amount;
    const contValue: Record<string, bigint> =
      datum.rewardPolicy === ""
        ? { lovelace: currentLovelace - params.amount, [threadUnit]: 1n }
        : {
            lovelace: currentLovelace,
            [threadUnit]: 1n,
            ...(remainingReward > 0n
              ? { [datum.rewardPolicy + datum.rewardAssetName]: remainingReward }
              : {}),
          };

    // The continuing campaign output must still meet the ledger's min-ADA.
    // Campaigns created with `createCampaign` lock a reserve for this; older
    // ones funded with exactly the promised total cannot pay their last claim.
    const minContLovelace = await this.campaignOutputMinLovelace(contValue, updatedDatum);
    if (contValue.lovelace! < minContLovelace) {
      throw new Error(
        `Campaign cannot pay this claim: it would keep ${contValue.lovelace} lovelace, ` +
          `below the ${minContLovelace} lovelace min-ADA its UTxO must hold. ` +
          `This campaign was funded without a min-ADA reserve; the creator can close it after the deadline.`,
      );
    }

    const proofData = params.proof.map((step) =>
      step.side === "Left" ? mConStr0([step.hash]) : mConStr1([step.hash]),
    );
    const claimRedeemer = mConStr0([
      params.index,
      claimantVkh,
      params.amount,
      proofData,
    ]);

    const parts: TxPart[] = [
      spend.plutus({
        utxo: params.campaignUtxo,
        script: { code: campaignScript, version: LANGUAGE_VERSION },
        redeemer: { data: claimRedeemer },
        label: "campaign",
      }),
      output({
        address: campaignAddress,
        value: contValue,
        datum: { type: "inline", data: encodeCampaignDatum(updatedDatum) },
        label: "campaignContinuation",
      }),
      guard.pubKey({ keyHash: claimantVkh }),
    ];

    const settingsRef = params.settingsRefUtxo ?? (await this.getSettings())?.utxo;
    if (settingsRef) {
      if (decodeSettingsDatum(settingsRef.output.plutusData!).current.paused) {
        throw new Error("Claims are paused by RewardRail governance. Try again later.");
      }
      parts.push(referenceInput({ utxo: settingsRef }));
    }

    if (datum.vestingDurationMs === 0n) {
      const payoutValue: Record<string, bigint> =
        datum.rewardPolicy === ""
          ? { lovelace: params.amount }
          : {
              lovelace: 2_000_000n,
              [datum.rewardPolicy + datum.rewardAssetName]: params.amount,
            };
      parts.push(
        output({
          address: recipientAddr,
          value: payoutValue,
          label: "claimantPayout",
        }),
      );
    } else {
      const nowMs = params.nowMs ?? BigInt(Date.now() - 10_000);
      const endMs = nowMs + datum.vestingDurationMs;
      const recoveryMs = endMs + BigInt(DEFAULT_VESTING_RECOVERY_GRACE_MS);

      const vestingValue: Record<string, bigint> =
        datum.rewardPolicy === ""
          ? { lovelace: params.amount }
          : {
              lovelace: 2_000_000n,
              [datum.rewardPolicy + datum.rewardAssetName]: params.amount,
            };
      parts.push(
        validity({ from: nowMs }),
        output({
          address: vestingAddress,
          value: vestingValue,
          datum: {
            type: "inline",
            data: encodeVestingDatum({
              beneficiaryVkh: claimantVkh,
              lockerVkh: datum.creator,
              rewardPolicy: datum.rewardPolicy,
              rewardAssetName: datum.rewardAssetName,
              total: params.amount,
              startTimeMs: nowMs,
              endTimeMs: endMs,
              recoveryTimeMs: recoveryMs,
            }),
          },
          label: "vestingPayout",
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  };

  /**
   * Publish a new Merkle root (e.g. next epoch distribution) and optionally
   * top up campaign funds or reset the claim bitmap. Creator-only.
   */
  updateRoot = async (params: UpdateRootParams): Promise<BuiltTx> => {
    if (!params.campaignUtxo.output.plutusData) {
      throw new Error("Campaign UTxO is missing inline CampaignDatum");
    }
    const datum = decodeCampaignDatum(params.campaignUtxo.output.plutusData);
    const resetBitmap = params.resetBitmap ?? false;
    const topUp = params.topUpAmount ?? 0n;

    const { campaignScript, campaignPolicyId, campaignAddress } =
      this.getScripts();
    const threadUnit = campaignPolicyId + datum.campaignId;

    const currentLovelace = getUtxoAssetQuantity(params.campaignUtxo, "", "");
    const currentReward = getUtxoAssetQuantity(
      params.campaignUtxo,
      datum.rewardPolicy,
      datum.rewardAssetName,
    );

    const updatedDatum: CampaignDatum = {
      ...datum,
      merkleRoot: params.newMerkleRoot.toLowerCase(),
      claimedBitmap: resetBitmap ? "" : datum.claimedBitmap,
    };

    const contValue: Record<string, bigint> =
      datum.rewardPolicy === ""
        ? { lovelace: currentLovelace + topUp, [threadUnit]: 1n }
        : {
            lovelace: currentLovelace,
            [threadUnit]: 1n,
            [datum.rewardPolicy + datum.rewardAssetName]: currentReward + topUp,
          };

    const { parts: feeParts } =
      topUp > 0n
        ? await this.feeParts(datum.campaignId, datum.rewardPolicy, datum.rewardAssetName, topUp)
        : { parts: [] };

    return this.builder.build(
      [
        ...feeParts,
        spend.plutus({
          utxo: params.campaignUtxo,
          script: { code: campaignScript, version: LANGUAGE_VERSION },
          redeemer: {
            data: mConStr1([
              params.newMerkleRoot.toLowerCase(),
              resetBitmap ? mConStr1([]) : mConStr0([]),
            ]),
          },
          label: "campaign",
        }),
        output({
          address: campaignAddress,
          value: contValue,
          datum: { type: "inline", data: encodeCampaignDatum(updatedDatum) },
          label: "campaignContinuation",
        }),
        guard.pubKey({ keyHash: datum.creator }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Close an expired campaign after `deadline`, burning its thread NFT and
   * reclaiming all remaining locked funds back to the creator wallet.
   */
  closeCampaign = async (
    campaignUtxo: UTxO,
    nowMs?: bigint,
  ): Promise<BuiltTx> => {
    if (!campaignUtxo.output.plutusData) {
      throw new Error("Campaign UTxO is missing inline CampaignDatum");
    }
    const datum = decodeCampaignDatum(campaignUtxo.output.plutusData);
    const { campaignScript } = this.getScripts();
    const validFrom = nowMs ?? datum.deadline + 1_000n;

    return this.builder.build(
      [
        spend.plutus({
          utxo: campaignUtxo,
          script: { code: campaignScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr2([]) },
          label: "campaign",
        }),
        mint.plutus({
          script: { code: campaignScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([datum.campaignId]) },
          assets: { [datum.campaignId]: -1n },
        }),
        validity({ from: validFrom }),
        guard.pubKey({ keyHash: datum.creator }),
      ],
      { payer: this.wallet },
    );
  };

  /** Find the campaign UTxO produced by a given transaction hash. */
  getCampaignUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const { campaignAddress } = this.getScripts();
    return utxos.find(
      (u) =>
        u.output.address === campaignAddress &&
        u.output.plutusData !== undefined,
    );
  };

  /** Fetch and decode all live campaigns locked at `campaignAddress`. */
  fetchCampaigns = async (): Promise<CampaignOnChain[]> => {
    const { campaignAddress, campaignPolicyId } = this.getScripts();
    const utxos = await this.provider.fetchAddressUTxOs(campaignAddress);
    const campaigns: CampaignOnChain[] = [];
    const reserves = new Map<string, Promise<bigint>>();
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      let datum: CampaignDatum;
      try {
        datum = decodeCampaignDatum(utxo.output.plutusData);
      } catch {
        continue; // Ignore non-campaign UTxOs sent to the script address.
      }
      // Anyone can send a UTxO with a campaign-shaped datum to the script
      // address. Only one holding its thread NFT is an authentic campaign.
      if (getUtxoAssetQuantity(utxo, campaignPolicyId, datum.campaignId) !== 1n) continue;
      const key = datum.rewardPolicy + datum.rewardAssetName;
      if (!reserves.has(key)) {
        reserves.set(
          key,
          this.estimateReserve({
            rewardPolicy: datum.rewardPolicy,
            rewardAssetName: datum.rewardAssetName,
          }),
        );
      }
      const lovelace = getUtxoAssetQuantity(utxo, "", "");
      const isAda = datum.rewardPolicy === "";
      const reserve = await reserves.get(key)!;
      const reserveLovelace = isAda ? (lovelace < reserve ? lovelace : reserve) : lovelace;
      campaigns.push({
        utxo,
        datum,
        remainingReward: isAda
          ? lovelace - reserveLovelace
          : getUtxoAssetQuantity(utxo, datum.rewardPolicy, datum.rewardAssetName),
        lovelace,
        reserveLovelace,
      });
    }
    return campaigns;
  };

  // ------------------------------ Governance -------------------------------

  /**
   * Deploy a `ContractsLibrary` settings instance owned by the connected
   * wallet: mints the settings NFT and locks `settings` (default: RewardRail
   * pricing with the wallet as treasury) at the settings script. Returns the
   * deployment to configure clients with; the wallet's staking key becomes the
   * campaigns' staking key unless `stakeKeyHash` is given.
   */
  deploySettings = async (
    opts: { settings?: ProtocolSettings; applyDelayMs?: bigint; stakeKeyHash?: string } = {},
  ): Promise<{ builtTx: BuiltTx; deployment: RewardRailDeployment }> => {
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const adminKeyHash = addressToPaymentVkh(changeAddress);
    const settings = opts.settings ?? defaultProtocolSettings(adminKeyHash);
    const invalid = validateProtocolSettings(settings);
    if (invalid) throw new Error(invalid);

    const deployment: RewardRailDeployment = {
      settings: {
        seedTxHash: seed.txHash,
        seedOutputIndex: seed.outputIndex,
        adminKeyHash,
        applyDelayMs: opts.applyDelayMs ?? 0n,
      },
      stakeKeyHash:
        opts.stakeKeyHash ?? deserializeAddress(changeAddress).stakeCredentialHash ?? "",
    };
    const { settingsScript, settingsAddress, settingsUnit } = this.settingsScripts(
      deployment.settings,
    );
    const datum = encodeSettingsDatum({ current: settings, next: null, nextApply: null });
    // Size the min-ADA for the largest state the UTxO reaches (a proposal
    // pending in `next`), so later proposals never need a top-up.
    const lovelace = await this.settingsMinLovelace(settingsAddress, settingsUnit, {
      current: settings,
      next: settings,
      nextApply: 2n ** 63n - 1n,
    });

    const builtTx = await this.builder.build(
      [
        // The settings output is the transaction's first output (out_ix 0).
        output({
          address: settingsAddress,
          value: { lovelace, [settingsUnit]: 1n },
          datum: { type: "inline", data: datum },
          label: "settings",
        }),
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: settingsScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([0]) }, // Mint { out_ix: 0 }
          assets: { [SETTINGS_TOKEN_NAME_HEX]: 1n },
        }),
        guard.pubKey({ keyHash: adminKeyHash }),
      ],
      { payer: this.wallet },
    );
    return { builtTx, deployment };
  };

  /**
   * Propose new settings (step 1 of 2). They become appliable after the
   * deployment's `applyDelayMs` timelock, counted from the end of this
   * transaction's validity window (`validForMs`, default 90 s).
   */
  proposeSettings = async (
    next: ProtocolSettings,
    opts: { nowMs?: number; validForMs?: number } = {},
  ): Promise<{ builtTx: BuiltTx; appliableFromMs: bigint }> => {
    const state = await this.requireSettings();
    const invalid = validateProtocolSettings(next);
    if (invalid) throw new Error(invalid);
    const d = this.deployment.settings!;
    const now = opts.nowMs ?? Date.now();
    const until = now + (opts.validForMs ?? 90_000);
    // One extra slot of margin: the validity bound is rounded to a slot.
    const appliableFromMs = BigInt(until) + d.applyDelayMs + 2_000n;
    const datum = encodeSettingsDatum({
      current: state.datum.current,
      next,
      nextApply: appliableFromMs,
    });
    const builtTx = await this.settingsSpend(state, mConStr0([0]), datum, [
      validity({ until }),
    ]);
    return { builtTx, appliableFromMs };
  };

  /** Apply the proposed settings once their timelock has passed (step 2 of 2). */
  applySettings = async (opts: { nowMs?: number } = {}): Promise<BuiltTx> => {
    const state = await this.requireSettings();
    const { next, nextApply } = state.datum;
    if (next === null || nextApply === null) throw new Error("There is no proposed change to apply.");
    const now = BigInt(opts.nowMs ?? Date.now());
    const from = nextApply + 1_000n;
    if (now < from + 1_000n) {
      const secs = Number((from + 1_000n - now + 999n) / 1_000n);
      throw new Error(`The governance timelock has not passed yet. Try again in ${secs} s.`);
    }
    const datum = encodeSettingsDatum({ current: next, next: null, nextApply: null });
    return this.settingsSpend(state, mConStr1([0]), datum, [validity({ from })]);
  };

  /** Min-ADA of a settings UTxO holding `datum`. */
  private async settingsMinLovelace(address: string, unit: string, datum: SettingsDatum): Promise<bigint> {
    return minCoin(
      output({
        address,
        value: { lovelace: 1n, [unit]: 1n },
        datum: { type: "inline", data: encodeSettingsDatum(datum) },
      }),
      { coinsPerUtxoSize: await this.coinsPerUtxoSize() },
    );
  }

  private async requireSettings(): Promise<SettingsState> {
    const state = await this.getSettings();
    if (state === null) throw new Error("This deployment has no protocol settings.");
    return state;
  }

  /** Spend the settings UTxO back to itself (out_ix 0) with a new datum. */
  private async settingsSpend(
    state: SettingsState,
    redeemer: ReturnType<typeof mConStr0> | ReturnType<typeof mConStr1>,
    datum: ReturnType<typeof encodeSettingsDatum>,
    extra: TxPart[],
  ): Promise<BuiltTx> {
    const { settingsScript, settingsAddress, settingsUnit } = this.getScripts();
    const value: Record<string, bigint> = {};
    for (const a of state.utxo.output.amount) value[a.unit] = BigInt(a.quantity);
    // The validator accepts a continuation holding at least the input value,
    // so add lovelace when a bigger datum raises the min-ADA.
    const decoded = decodeSettingsDatum(serializeData(datum));
    const needed = await this.settingsMinLovelace(settingsAddress, settingsUnit, decoded);
    if ((value.lovelace ?? 0n) < needed) value.lovelace = needed;
    return this.builder.build(
      [
        output({
          address: settingsAddress,
          value,
          datum: { type: "inline", data: datum },
          label: "settings",
        }),
        spend.plutus({
          utxo: state.utxo,
          script: { code: settingsScript, version: LANGUAGE_VERSION },
          redeemer: { data: redeemer },
          label: "settingsInput",
        }),
        guard.pubKey({ keyHash: this.deployment.settings!.adminKeyHash }),
        ...extra,
      ],
      { payer: this.wallet },
    );
  }
}
