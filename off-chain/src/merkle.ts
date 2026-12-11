import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

/** A single reward allocation committed as a leaf in a RewardRail Merkle tree. */
export type RewardEntry = {
  /** Zero-based leaf index (also the bit index in `claimed_bitmap`). */
  index: number;
  /** 28-byte (56 hex chars) payment verification key hash of the claimant. */
  claimant: string;
  /** Reward quantity in base units (lovelace for ADA, or native token units). */
  amount: bigint;
};

/** One directional step in a Merkle inclusion proof. */
export type ProofStep =
  | { side: "Left"; hash: string }
  | { side: "Right"; hash: string };

/** Maximum supported leaf index per campaign UTxO (matches `bitmap.ak`). */
export const MAX_CLAIM_INDEX = 2047;

/** Encode a non-negative integer as big-endian fixed-width bytes. */
function intToBigEndian(value: bigint, byteLength: number): Uint8Array {
  if (value < 0n) throw new Error(`Expected non-negative integer, got ${value}`);
  const out = new Uint8Array(byteLength);
  let v = value;
  for (let i = byteLength - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) {
    throw new Error(`Integer ${value} overflows ${byteLength} bytes`);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** 32-byte `blake2b_256` hash returning lowercase hex. */
export function blake2b256Hex(data: Uint8Array): string {
  return bytesToHex(blake2b(data, { dkLen: 32 }));
}

/**
 * Derive the deterministic 32-byte `campaign_id` from a consumed seed UTxO.
 * Matches `derive_campaign_id` in `on-chain/lib/rewardrail/types.ak`:
 *   `blake2b_256(tx_id || be4(output_index))`
 */
export function deriveCampaignId(txHashHex: string, outputIndex: number): string {
  const txIdBytes = hexToBytes(txHashHex);
  if (txIdBytes.length !== 32) {
    throw new Error(`txHash must be 32 bytes (64 hex chars), got ${txIdBytes.length}`);
  }
  return blake2b256Hex(
    concatBytes(txIdBytes, intToBigEndian(BigInt(outputIndex), 4)),
  );
}

/**
 * Compute the 32-byte `blake2b_256` leaf hash for `(index, claimant, amount)`.
 * Matches `hash_leaf` in `on-chain/lib/rewardrail/merkle.ak`:
 *   `blake2b_256(be4(index) || claimant_vkh_28 || be8(amount))`
 */
export function hashLeaf(
  index: number,
  claimantVkhHex: string,
  amount: bigint,
): string {
  if (!Number.isInteger(index) || index < 0 || index > MAX_CLAIM_INDEX) {
    throw new Error(`index must be an integer in 0..${MAX_CLAIM_INDEX}, got ${index}`);
  }
  if (amount <= 0n) {
    throw new Error(`amount must be positive, got ${amount}`);
  }
  const claimantBytes = hexToBytes(claimantVkhHex);
  if (claimantBytes.length !== 28) {
    throw new Error(
      `claimant VKH must be 28 bytes (56 hex chars), got ${claimantBytes.length}`,
    );
  }
  return blake2b256Hex(
    concatBytes(
      intToBigEndian(BigInt(index), 4),
      claimantBytes,
      intToBigEndian(amount, 8),
    ),
  );
}

/**
 * Hash two 32-byte child nodes into their parent node.
 * Matches `hash_pair` in `on-chain/lib/rewardrail/merkle.ak`.
 */
export function hashPair(leftHex: string, rightHex: string): string {
  return blake2b256Hex(concatBytes(hexToBytes(leftHex), hexToBytes(rightHex)));
}

/** Fold a Merkle proof from `leafHex` up to its root. */
export function computeRoot(leafHex: string, proof: ProofStep[]): string {
  return proof.reduce(
    (acc, step) =>
      step.side === "Left"
        ? hashPair(step.hash, acc)
        : hashPair(acc, step.hash),
    leafHex,
  );
}

/** Verify a Merkle inclusion proof off-chain (mirrors `merkle.verify_proof`). */
export function verifyProof(
  leafHex: string,
  proof: ProofStep[],
  expectedRootHex: string,
): boolean {
  return (
    expectedRootHex.length === 64 &&
    computeRoot(leafHex, proof) === expectedRootHex.toLowerCase()
  );
}

export type RewardMerkleTree = {
  /** 32-byte lowercase hex Merkle root. */
  root: string;
  /** Entries ordered by their leaf position. */
  entries: RewardEntry[];
  /** Generate the inclusion proof for the entry with `entry.index === index`. */
  getProof: (index: number) => ProofStep[];
  /** Look up an entry by its index. */
  getEntry: (index: number) => RewardEntry | undefined;
};

/**
 * Build a `blake2b_256` Merkle tree from a non-empty list of reward allocations.
 * If a tree level has an odd number of nodes, the trailing node is duplicated.
 */
export function buildMerkleTree(entries: RewardEntry[]): RewardMerkleTree {
  if (entries.length === 0) {
    throw new Error("Cannot build a Merkle tree from an empty entry list");
  }
  const seen = new Set<number>();
  for (const e of entries) {
    if (seen.has(e.index)) {
      throw new Error(`Duplicate reward entry index: ${e.index}`);
    }
    seen.add(e.index);
  }

  const ordered = [...entries].sort((a, b) => a.index - b.index);
  const leaves = ordered.map((e) => hashLeaf(e.index, e.claimant, e.amount));

  const levels: string[][] = [leaves];
  let current = leaves;
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!;
      const right = current[i + 1] ?? left;
      next.push(hashPair(left, right));
    }
    levels.push(next);
    current = next;
  }

  const root = current[0]!;
  const posByIndex = new Map<number, number>();
  ordered.forEach((e, pos) => posByIndex.set(e.index, pos));

  const getProof = (index: number): ProofStep[] => {
    const startPos = posByIndex.get(index);
    if (startPos === undefined) {
      throw new Error(`No entry with index ${index} in Merkle tree`);
    }
    const proof: ProofStep[] = [];
    let pos = startPos;
    for (let lvl = 0; lvl < levels.length - 1; lvl++) {
      const nodes = levels[lvl]!;
      const isRight = pos % 2 === 1;
      const siblingPos = isRight ? pos - 1 : pos + 1;
      const siblingHash = nodes[siblingPos] ?? nodes[pos]!;
      proof.push({ side: isRight ? "Left" : "Right", hash: siblingHash });
      pos = Math.floor(pos / 2);
    }
    return proof;
  };

  return {
    root,
    entries: ordered,
    getProof,
    getEntry: (index: number) => {
      const pos = posByIndex.get(index);
      return pos === undefined ? undefined : ordered[pos];
    },
  };
}

/**
 * Check whether leaf `index` is marked claimed in `bitmapHex` (MSB-first).
 * Matches `bitmap.is_claimed` in `on-chain/lib/rewardrail/bitmap.ak`.
 */
export function isClaimed(bitmapHex: string, index: number): boolean {
  if (index < 0 || index > MAX_CLAIM_INDEX) return false;
  const bytes = bitmapHex === "" ? new Uint8Array(0) : hexToBytes(bitmapHex);
  const byteIx = Math.floor(index / 8);
  if (byteIx >= bytes.length) return false;
  const mask = 1 << (7 - (index % 8));
  return (bytes[byteIx]! & mask) !== 0;
}

/**
 * Mark leaf `index` as claimed in `bitmapHex` (MSB-first), zero-padding on
 * the right if needed. Matches `bitmap.set_claimed` in `bitmap.ak`.
 */
export function setClaimed(bitmapHex: string, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > MAX_CLAIM_INDEX) {
    throw new Error(`index must be an integer in 0..${MAX_CLAIM_INDEX}, got ${index}`);
  }
  const existing = bitmapHex === "" ? new Uint8Array(0) : hexToBytes(bitmapHex);
  const byteIx = Math.floor(index / 8);
  const out = new Uint8Array(Math.max(existing.length, byteIx + 1));
  out.set(existing, 0);
  out[byteIx] = (out[byteIx] ?? 0) | (1 << (7 - (index % 8)));
  return bytesToHex(out);
}
