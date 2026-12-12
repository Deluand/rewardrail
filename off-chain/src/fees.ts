import {
  BuiltinByteString,
  ConStr,
  deserializeDatum,
  Integer,
  mConStr0,
  mConStr1,
} from "@meshsdk/core";

// Protocol fee model and `ProtocolSettings` codec. Mirrors
// `on-chain/lib/rewardrail/types.ak` exactly: the same brackets, the same
// rounding (one floor division at the end), the same minimum. The validator
// checks the treasury received at least this much, so any difference here
// would make transactions fail, never overcharge silently.

/** Highest fee rate the settings validator accepts (10%). */
export const MAX_FEE_BPS = 1_000;

/** Highest minimum fee the settings validator accepts (100 ADA). */
export const MAX_MIN_FEE_LOVELACE = 100_000_000n;

/** Most fee brackets the settings validator accepts. */
export const MAX_FEE_TIERS = 8;

/** A marginal bracket: `bps` applies to the part of an amount above `from`. */
export type FeeTier = {
  /** Lower bound in lovelace (the first bracket starts at 0). */
  from: bigint;
  /** Rate for this bracket in basis points. */
  bps: number;
};

/** Global RewardRail settings held in the `ContractsLibrary` settings UTxO. */
export type ProtocolSettings = {
  /** Brackets for ADA campaigns, ascending `from`, first `from === 0n`. */
  feeTiers: FeeTier[];
  /** Flat rate for native-token campaigns, paid in the reward token. */
  tokenFeeBps: number;
  /** Minimum fee in lovelace on every funding (creation or top-up). */
  minFeeLovelace: bigint;
  /** Payment key hash of the treasury that receives fees. */
  feeCollector: string;
  /** Emergency pause: claims and new funding stop; closing never does. */
  paused: boolean;
};

const ADA = 1_000_000n;

/**
 * RewardRail's default pricing, aligned with Merkl's published rates
 * (3% / 2.25% / 1.75% / 1.5%). The brackets apply per funding, in ADA,
 * because an on-chain validator cannot see a customer's total volume.
 */
export const DEFAULT_FEE_TIERS: FeeTier[] = [
  { from: 0n, bps: 300 },
  { from: 10_000n * ADA, bps: 225 },
  { from: 100_000n * ADA, bps: 175 },
  { from: 1_000_000n * ADA, bps: 150 },
];

export function defaultProtocolSettings(feeCollector: string): ProtocolSettings {
  return {
    feeTiers: DEFAULT_FEE_TIERS,
    tokenFeeBps: 300,
    minFeeLovelace: 5n * ADA,
    feeCollector,
    paused: false,
  };
}

/** Bracketed fee on `amount` lovelace (exactly as `types.tiered_fee`). */
export function tieredFee(tiers: FeeTier[], amount: bigint): bigint {
  let scaled = 0n;
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]!;
    if (amount <= tier.from) break;
    const next = tiers[i + 1];
    const upper = next !== undefined && amount >= next.from ? next.from : amount;
    scaled += (upper - tier.from) * BigInt(tier.bps);
  }
  return scaled / 10_000n;
}

/** What the treasury must receive when `amount` reward units are added. */
export type FundingFee = {
  /** Lovelace owed (ADA campaigns: brackets with the minimum; tokens: the minimum). */
  lovelace: bigint;
  /** Reward-token units owed (token campaigns only). */
  token: bigint;
};

/** Fee owed on a funding of `amount` units (exactly as `types.funding_fee`). */
export function fundingFee(
  settings: ProtocolSettings,
  isAda: boolean,
  amount: bigint,
): FundingFee {
  if (amount <= 0n) return { lovelace: 0n, token: 0n };
  if (isAda) {
    const fee = tieredFee(settings.feeTiers, amount);
    return {
      lovelace: fee > settings.minFeeLovelace ? fee : settings.minFeeLovelace,
      token: 0n,
    };
  }
  return {
    lovelace: settings.minFeeLovelace,
    token: (amount * BigInt(settings.tokenFeeBps)) / 10_000n,
  };
}

/** Same rules as `types.validate_protocol_settings`. */
export function validateProtocolSettings(s: ProtocolSettings): string | null {
  const [first, ...rest] = s.feeTiers;
  if (first === undefined) return "At least one fee bracket is required.";
  if (s.feeTiers.length > MAX_FEE_TIERS) return `At most ${MAX_FEE_TIERS} fee brackets.`;
  if (first.from !== 0n) return "The first fee bracket must start at 0.";
  let previous = first.from;
  for (const t of [first, ...rest]) {
    if (t !== first && t.from <= previous) return "Fee brackets must be in ascending order.";
    if (!Number.isInteger(t.bps) || t.bps < 0 || t.bps > MAX_FEE_BPS) {
      return `Fee rates must be between 0 and ${MAX_FEE_BPS} bps.`;
    }
    previous = t.from;
  }
  if (!Number.isInteger(s.tokenFeeBps) || s.tokenFeeBps < 0 || s.tokenFeeBps > MAX_FEE_BPS) {
    return `The token fee must be between 0 and ${MAX_FEE_BPS} bps.`;
  }
  if (s.minFeeLovelace < 0n || s.minFeeLovelace > MAX_MIN_FEE_LOVELACE) {
    return "The minimum fee must be between 0 and 100 ADA.";
  }
  if (!/^[0-9a-f]{56}$/i.test(s.feeCollector)) return "The fee collector must be a 28-byte key hash.";
  return null;
}

/** Encode `ProtocolSettings` as Mesh Plutus data (`Constr 0`). */
export function encodeProtocolSettings(s: ProtocolSettings) {
  return mConStr0([
    s.feeTiers.map((t) => mConStr0([t.from, BigInt(t.bps)])),
    BigInt(s.tokenFeeBps),
    s.minFeeLovelace,
    s.feeCollector,
    s.paused ? mConStr1([]) : mConStr0([]),
  ]);
}

/** On-chain `SettingsDatum` of `ContractsLibrary` settings. */
export type SettingsDatum = {
  current: ProtocolSettings;
  /** Proposed settings waiting for `nextApply`, if any. */
  next: ProtocolSettings | null;
  /** POSIX ms from which `next` can be applied. */
  nextApply: bigint | null;
};

/** Encode a `SettingsDatum { current, next, next_apply }`. */
export function encodeSettingsDatum(d: SettingsDatum) {
  return mConStr0([
    encodeProtocolSettings(d.current),
    d.next === null ? mConStr1([]) : mConStr0([encodeProtocolSettings(d.next)]),
    d.nextApply === null ? mConStr1([]) : mConStr0([d.nextApply]),
  ]);
}

type JsonData = ConStr | Integer | BuiltinByteString | { list: JsonData[] };

function fieldsOf(d: JsonData): JsonData[] {
  const f = (d as ConStr).fields;
  if (!Array.isArray(f)) throw new Error("Invalid settings datum: expected a constructor");
  return f as JsonData[];
}

function decodeSettings(d: JsonData): ProtocolSettings {
  const [tiers, tokenBps, minFee, collector, paused] = fieldsOf(d);
  const list = (tiers as { list: JsonData[] }).list;
  if (!Array.isArray(list)) throw new Error("Invalid settings datum: fee tiers");
  return {
    feeTiers: list.map((t) => {
      const [from, bps] = fieldsOf(t);
      return { from: BigInt((from as Integer).int), bps: Number((bps as Integer).int) };
    }),
    tokenFeeBps: Number((tokenBps as Integer).int),
    minFeeLovelace: BigInt((minFee as Integer).int),
    feeCollector: (collector as BuiltinByteString).bytes,
    paused: Number((paused as ConStr).constructor) === 1,
  };
}

function decodeOption<T>(d: JsonData, inner: (x: JsonData) => T): T | null {
  const c = d as ConStr;
  if (Number(c.constructor) === 1) return null;
  return inner(fieldsOf(d)[0]!);
}

/** Decode an inline `SettingsDatum` from CBOR hex. */
export function decodeSettingsDatum(plutusDataHex: string): SettingsDatum {
  const d = deserializeDatum<ConStr>(plutusDataHex) as unknown as JsonData;
  const [current, next, nextApply] = fieldsOf(d);
  return {
    current: decodeSettings(current!),
    next: decodeOption(next!, decodeSettings),
    nextApply: decodeOption(nextApply!, (x) => BigInt((x as Integer).int)),
  };
}

/** Human-readable fee rate, e.g. `300` -> `"3%"`, `225` -> `"2.25%"`. */
export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}
