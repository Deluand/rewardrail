import { pubKeyAddress, scriptAddress, serializeAddressObj } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { buildMerkleTree, hashLeaf, verifyProof } from "./merkle.js";
import { allocateProRata, normalizeUnit, snapshotHolders, type Holder } from "./snapshot.js";

const POLICY = "ab".repeat(28);
const UNIT = POLICY + "4c50"; // "LP"
const key = (n: number) => n.toString(16).padStart(2, "0").repeat(28);
const addr = (n: number, stake?: number) =>
  serializeAddressObj(pubKeyAddress(key(n), stake === undefined ? undefined : key(stake)), 0);
const scriptAddr = serializeAddressObj(scriptAddress("cd".repeat(28)), 0);

const fetcherOf = (rows: { address: string; quantity: string }[]) => ({
  fetchAssetAddresses: async (asset: string) => {
    expect(asset).toBe(UNIT);
    return rows;
  },
});

describe("snapshotHolders", () => {
  it("groups addresses by payment key, skips scripts and exclusions, sorts by balance", async () => {
    const snap = await snapshotHolders(
      fetcherOf([
        { address: addr(1), quantity: "100" },
        { address: addr(1, 9), quantity: "50" }, // same payment key, different stake key
        { address: addr(2), quantity: "300" },
        { address: addr(3), quantity: "10" },
        { address: scriptAddr, quantity: "1000" }, // e.g. a DEX pool
        { address: addr(4), quantity: "0" },
      ]),
      ` ${UNIT.toUpperCase()} `,
      { exclude: [addr(3)] },
    );
    expect(snap.unit).toBe(UNIT);
    expect(snap.holders.map((h) => [h.vkh, h.quantity])).toEqual([
      [key(2), 300n],
      [key(1), 150n],
    ]);
    expect(snap.holders[1]!.address).toBe(addr(1)); // the address holding the most
    expect(snap.skippedScripts).toBe(1);
    expect(snap.excluded).toBe(1);
    expect(snap.observedSupply).toBe(1460n);
  });

  it("rejects malformed asset units", () => {
    expect(() => normalizeUnit("xyz")).toThrow(/policy ID/);
    expect(() => normalizeUnit("ab".repeat(20))).toThrow(/policy ID/);
    expect(normalizeUnit(`${POLICY}.4c50`)).toBe(UNIT);
  });
});

describe("allocateProRata", () => {
  const holders = (qs: number[]): Holder[] =>
    qs.map((q, i) => ({ vkh: key(i + 1), address: addr(i + 1), quantity: BigInt(q) }));

  it("splits proportionally and sums to exactly the total", () => {
    const plan = allocateProRata(holders([1, 1, 1]), 10_000_000n, { minAmount: 1n });
    expect(plan.recipients.map((r) => r.amount)).toEqual([3_333_334n, 3_333_333n, 3_333_333n]);
    expect(plan.recipients.reduce((s, r) => s + r.amount, 0n)).toBe(10_000_000n);
    expect(plan.entries.map((e) => e.index)).toEqual([0, 1, 2]);
  });

  it("drops dust holders and re-splits so nobody gets less than the minimum", () => {
    const plan = allocateProRata(holders([900, 150, 1]), 10_000_000n, { minAmount: 1_000_000n });
    expect(plan.recipients.map((r) => r.vkh)).toEqual([key(1), key(2)]);
    expect(plan.recipients.every((r) => r.amount >= 1_000_000n)).toBe(true);
    expect(plan.allocated).toBe(10_000_000n);
    expect(plan.dropped).toBe(1);
  });

  it("splits equally when weighting is equal, whatever each holder has", () => {
    const plan = allocateProRata(holders([1000, 1, 1]), 9_000_000n, { weighting: "equal" });
    expect(plan.recipients.map((r) => r.amount)).toEqual([3_000_000n, 3_000_000n, 3_000_000n]);
  });

  it("caps recipients to the largest holders", () => {
    const plan = allocateProRata(holders([50, 40, 30, 20]), 100_000_000n, { maxRecipients: 2 });
    expect(plan.recipients.map((r) => r.vkh)).toEqual([key(1), key(2)]);
    expect(plan.dropped).toBe(2);
  });

  it("produces entries whose Merkle proofs verify", () => {
    const plan = allocateProRata(holders([7, 5, 3, 2, 1]), 25_000_000n);
    const tree = buildMerkleTree(plan.entries);
    for (const e of plan.entries) {
      expect(verifyProof(hashLeaf(e.index, e.claimant, e.amount), tree.getProof(e.index), tree.root)).toBe(true);
    }
  });

  it("returns an empty plan when the total cannot reach anyone", () => {
    const plan = allocateProRata(holders([1, 1]), 500_000n);
    expect(plan.entries).toEqual([]);
    expect(plan.allocated).toBe(0n);
  });
});
