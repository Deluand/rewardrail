import { deserializeAddress } from "@meshsdk/core";

import type { RewardEntry } from "./merkle.js";

// Snapshot -> distribution: turn on-chain holdings of a native asset into a
// RewardRail reward list. This is how a protocol rewards its token holders or
// LP-token holders without collecting addresses by hand:
//
//   const holders = await snapshotHolders(provider, lpTokenUnit);
//   const plan = allocateProRata(holders, 1_000_000_000n);
//   // plan.entries -> buildMerkleTree -> createCampaign
//
// Framework-agnostic: works with any Mesh fetcher that implements
// `fetchAssetAddresses` (Blockfrost, Koios, Maestro, Yaci, ...).

/** Most recipients a single campaign supports (one claim-bitmap bit per index). */
export const SNAPSHOT_MAX_RECIPIENTS = 2048;

export type AssetHoldersFetcher = {
  fetchAssetAddresses(asset: string): Promise<{ address: string; quantity: string }[]>;
};

/** One eligible holder: a payment key that can sign a claim. */
export type Holder = {
  /** 28-byte payment verification key hash (the claimant in the Merkle leaf). */
  vkh: string;
  /** Representative address (the one holding the most), for display and payouts. */
  address: string;
  /** Asset quantity summed over every address sharing this payment key. */
  quantity: bigint;
};

export type Snapshot = {
  /** Asset unit (policy ID + hex asset name) that was snapshotted. */
  unit: string;
  /** Eligible holders, largest balance first (ties broken by key hash). */
  holders: Holder[];
  /** Addresses holding the asset that cannot claim (script addresses: DEX pools, vaults, ...). */
  skippedScripts: number;
  /** Addresses removed through `exclude`. */
  excluded: number;
  /** Total supply observed across all holding addresses, including skipped ones. */
  observedSupply: bigint;
};

export type SnapshotOptions = {
  /** Addresses or payment key hashes to leave out (treasury, team, burn address, ...). */
  exclude?: string[];
};

const HEX = /^[0-9a-f]*$/;

/** Normalize an asset unit: lowercase hex, policy ID (56) plus an optional asset name. */
export function normalizeUnit(unit: string): string {
  const u = unit.trim().toLowerCase().replace(/[.\s]/g, "");
  if (u.length < 56 || u.length > 120 || u.length % 2 !== 0 || !HEX.test(u)) {
    throw new Error("Asset unit must be the policy ID (56 hex chars) followed by the hex asset name.");
  }
  return u;
}

function paymentKeyOf(address: string): string | null {
  try {
    const { pubKeyHash } = deserializeAddress(address);
    return pubKeyHash && pubKeyHash.length === 56 ? pubKeyHash.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Read every address holding `unit` and group it by payment key. Script
 * addresses are skipped because a claim must be signed by the claimant's key.
 */
export async function snapshotHolders(
  fetcher: AssetHoldersFetcher,
  unit: string,
  opts: SnapshotOptions = {},
): Promise<Snapshot> {
  const asset = normalizeUnit(unit);
  const rows = await fetcher.fetchAssetAddresses(asset);

  const excluded = new Set<string>();
  for (const e of opts.exclude ?? []) {
    const v = e.trim();
    if (!v) continue;
    excluded.add(v.toLowerCase());
    const key = paymentKeyOf(v);
    if (key) excluded.add(key);
  }

  let skippedScripts = 0;
  let excludedCount = 0;
  let observedSupply = 0n;
  const byKey = new Map<string, { quantity: bigint; address: string; best: bigint }>();

  for (const row of rows) {
    const quantity = BigInt(row.quantity);
    if (quantity <= 0n) continue;
    observedSupply += quantity;
    const key = paymentKeyOf(row.address);
    if (!key) {
      skippedScripts++;
      continue;
    }
    if (excluded.has(key) || excluded.has(row.address.toLowerCase())) {
      excludedCount++;
      continue;
    }
    const cur = byKey.get(key);
    if (!cur) byKey.set(key, { quantity, address: row.address, best: quantity });
    else {
      cur.quantity += quantity;
      if (quantity > cur.best) {
        cur.best = quantity;
        cur.address = row.address;
      }
    }
  }

  const holders: Holder[] = [...byKey.entries()]
    .map(([vkh, v]) => ({ vkh, address: v.address, quantity: v.quantity }))
    .sort((a, b) => (b.quantity === a.quantity ? (a.vkh < b.vkh ? -1 : 1) : b.quantity > a.quantity ? 1 : -1));

  return { unit: asset, holders, skippedScripts, excluded: excludedCount, observedSupply };
}

export type AllocationOptions = {
  /**
   * `"balance"` (default): shares proportional to each holder's balance.
   * `"equal"`: every holder gets the same share, whatever they hold.
   */
  weighting?: "balance" | "equal";
  /** Smallest reward worth paying; holders whose share is below it are dropped (default 1 ADA). */
  minAmount?: bigint;
  /** Recipient cap; the largest holders are kept (default and maximum 2048). */
  maxRecipients?: number;
};

export type Allocation = {
  /** Reward entries with sequential indices, ready for `buildMerkleTree`. */
  entries: RewardEntry[];
  /** The holder behind each entry, aligned with `entries`. */
  recipients: (Holder & { amount: bigint })[];
  /** Exactly `total` unless every holder was dropped. */
  allocated: bigint;
  /** Holders left out by `minAmount` or `maxRecipients`. */
  dropped: number;
};

/**
 * Split `total` across holders in proportion to their balance, using the
 * largest-remainder method so the amounts sum to exactly `total`. Holders whose
 * share would be below `minAmount` are dropped and the total is re-split among
 * the rest, so nobody receives dust. Deterministic for a given snapshot.
 */
export function allocateProRata(holders: Holder[], total: bigint, opts: AllocationOptions = {}): Allocation {
  if (total <= 0n) throw new Error("Total reward must be above 0.");
  const minAmount = opts.minAmount ?? 1_000_000n;
  const cap = Math.min(opts.maxRecipients ?? SNAPSHOT_MAX_RECIPIENTS, SNAPSHOT_MAX_RECIPIENTS);

  const weightOf = opts.weighting === "equal" ? () => 1n : (h: Holder) => h.quantity;
  let pool = holders.filter((h) => h.quantity > 0n).slice(0, cap);
  const startCount = holders.length;

  for (;;) {
    if (pool.length === 0) return { entries: [], recipients: [], allocated: 0n, dropped: startCount };
    const weight = pool.reduce((s, h) => s + weightOf(h), 0n);
    const shares = pool.map((h) => {
      const exact = total * weightOf(h);
      return { h, base: exact / weight, rem: exact % weight };
    });
    let left = total - shares.reduce((s, x) => s + x.base, 0n);
    // Hand out the leftover units by largest remainder (ties: larger holder first, then key).
    const order = shares
      .map((x, i) => i)
      .sort((a, b) => {
        const A = shares[a]!;
        const B = shares[b]!;
        if (A.rem !== B.rem) return B.rem > A.rem ? 1 : -1;
        if (A.h.quantity !== B.h.quantity) return B.h.quantity > A.h.quantity ? 1 : -1;
        return A.h.vkh < B.h.vkh ? -1 : 1;
      });
    for (const i of order) {
      if (left === 0n) break;
      shares[i]!.base += 1n;
      left -= 1n;
    }

    const tooSmall = shares.filter((x) => x.base < minAmount);
    if (tooSmall.length > 0) {
      // Drop the smallest holders and re-split, so the total still goes out in full.
      const drop = new Set(tooSmall.map((x) => x.h.vkh));
      pool = pool.filter((h) => !drop.has(h.vkh));
      continue;
    }

    const recipients = shares.map((x) => ({ ...x.h, amount: x.base }));
    return {
      entries: recipients.map((r, index) => ({ index, claimant: r.vkh, amount: r.amount })),
      recipients,
      allocated: total,
      dropped: startCount - recipients.length,
    };
  }
}
