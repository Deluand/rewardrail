import { describe, expect, it } from "vitest";

import { resolvePaymentKeyHash, serializeAddressObj, pubKeyAddress, serializeData } from "@meshsdk/core";

import {
  DEFAULT_COINS_PER_UTXO_SIZE,
  encodeCampaignDatum,
  getBundledValidators,
  hasBundledBlueprint,
  RewardRailContract,
} from "./contract.js";
import {
  buildMerkleTree,
  deriveCampaignId,
  hashLeaf,
  isClaimed,
  setClaimed,
  verifyProof,
} from "./merkle.js";

const bundled = hasBundledBlueprint();

const VKH_A = "11111111111111111111111111111111111111111111111111111111";
const VKH_B = "22222222222222222222222222222222222222222222222222222222";
const VKH_C = "33333333333333333333333333333333333333333333333333333333";
const VKH_D = "44444444444444444444444444444444444444444444444444444444";
const CLAIMANT_ADDR = serializeAddressObj(pubKeyAddress(VKH_B), 0);

describe("RewardRail Merkle & bitmap engine", () => {
  it("builds a 4-leaf blake2b_256 Merkle tree and verifies all proofs", () => {
    const entries = [
      { index: 0, claimant: VKH_A, amount: 5_000_000n },
      { index: 1, claimant: VKH_B, amount: 10_000_000n },
      { index: 2, claimant: VKH_C, amount: 15_000_000n },
      { index: 3, claimant: VKH_D, amount: 20_000_000n },
    ];
    const tree = buildMerkleTree(entries);
    expect(tree.root).toMatch(/^[0-9a-f]{64}$/);

    for (const e of entries) {
      const leaf = hashLeaf(e.index, e.claimant, e.amount);
      const proof = tree.getProof(e.index);
      expect(verifyProof(leaf, proof, tree.root)).toBe(true);
    }

    // Forged amount must fail verification.
    const forged = hashLeaf(0, VKH_A, 99_000_000n);
    expect(verifyProof(forged, tree.getProof(0), tree.root)).toBe(false);
  });

  it("handles odd-sized and single-leaf trees", () => {
    const single = buildMerkleTree([
      { index: 0, claimant: VKH_A, amount: 1_000_000n },
    ]);
    expect(single.getProof(0)).toEqual([]);
    expect(
      verifyProof(hashLeaf(0, VKH_A, 1_000_000n), [], single.root),
    ).toBe(true);

    const odd = buildMerkleTree([
      { index: 0, claimant: VKH_A, amount: 1_000_000n },
      { index: 1, claimant: VKH_B, amount: 2_000_000n },
      { index: 2, claimant: VKH_C, amount: 3_000_000n },
    ]);
    for (const e of odd.entries) {
      expect(
        verifyProof(
          hashLeaf(e.index, e.claimant, e.amount),
          odd.getProof(e.index),
          odd.root,
        ),
      ).toBe(true);
    }
  });

  it("tracks claimed bits MSB-first across byte boundaries", () => {
    expect(isClaimed("", 0)).toBe(false);
    const b1 = setClaimed("", 0);
    expect(b1).toBe("80");
    expect(isClaimed(b1, 0)).toBe(true);
    expect(isClaimed(b1, 1)).toBe(false);

    const b2 = setClaimed(b1, 9);
    const b3 = setClaimed(b2, 7);
    expect(b3).toBe("8140");
    expect(isClaimed(b3, 0)).toBe(true);
    expect(isClaimed(b3, 7)).toBe(true);
    expect(isClaimed(b3, 9)).toBe(true);
    expect(isClaimed(b3, 8)).toBe(false);
  });

  it("derives deterministic 32-byte campaign IDs from seed UTxOs", () => {
    const id = deriveCampaignId(
      "9999999999999999999999999999999999999999999999999999999999999999",
      0,
    );
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("RewardRail off-chain contract bindings", () => {
  it.runIf(bundled)("bundles all 5 RewardRail validators from blueprint", () => {
    const v = getBundledValidators();
    expect(v.campaignMint.length).toBeGreaterThan(0);
    expect(v.campaignSpend.length).toBeGreaterThan(0);
    expect(v.rewardVesting.length).toBeGreaterThan(0);
    expect(v.protocolSettingsMint.length).toBeGreaterThan(0);
    expect(v.protocolSettingsSpend.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives preprod campaign and vesting addresses from bundled blueprint",
    () => {
      const contract = new RewardRailContract({
        provider: undefined as never,
        wallet: undefined as never,
        network: "preprod",
      });
      const scripts = contract.getScripts();
      expect(scripts.campaignPolicyId).toMatch(/^[0-9a-f]{56}$/);
      expect(scripts.vestingScriptHash).toMatch(/^[0-9a-f]{56}$/);
      expect(scripts.campaignAddress.startsWith("addr_test")).toBe(true);
      expect(scripts.vestingAddress.startsWith("addr_test")).toBe(true);
    },
  );
});

describe("RewardRail min-ADA reserve", () => {
  // A provider stub that only serves protocol parameters.
  const providerWith = (coinsPerUtxoSize: number) =>
    ({
      fetchProtocolParameters: async () => ({ coinsPerUtxoSize }),
    }) as never;

  it.runIf(bundled)(
    "sizes the reserve for the largest campaign state and scales with coinsPerUtxoSize",
    async () => {
      const contract = new RewardRailContract({
        provider: providerWith(4310),
        wallet: undefined as never,
        network: "preprod",
      });
      const reserve = await contract.estimateReserve();
      // Full 2048-bit bitmap + thread NFT + datum: a few ADA, never "about 2".
      expect(reserve).toBeGreaterThan(2_000_000n);
      expect(reserve).toBeLessThan(5_000_000n);

      const doubled = await new RewardRailContract({
        provider: providerWith(8620),
        wallet: undefined as never,
        network: "preprod",
      }).estimateReserve();
      expect(doubled).toBe(reserve * 2n);
    },
  );

  it.runIf(bundled)("falls back to the default coinsPerUtxoSize without a provider", async () => {
    const contract = new RewardRailContract({
      provider: {} as never,
      wallet: undefined as never,
      network: "preprod",
    });
    const fallback = await contract.estimateReserve();
    const explicit = await new RewardRailContract({
      provider: providerWith(DEFAULT_COINS_PER_UTXO_SIZE),
      wallet: undefined as never,
      network: "preprod",
    }).estimateReserve();
    expect(fallback).toBe(explicit);
  });

  it.runIf(bundled)(
    "refuses a claim that would leave the campaign UTxO below min-ADA",
    async () => {
      const contract = new RewardRailContract({
        provider: providerWith(4310),
        // A payer snapshot: claimReward only reads the change address before the check.
        wallet: { changeAddress: CLAIMANT_ADDR, utxos: [] } as never,
        network: "preprod",
      });
      const { campaignAddress, campaignPolicyId } = contract.getScripts();
      const claimant = resolvePaymentKeyHash(CLAIMANT_ADDR);
      const amount = 10_000_000n;
      const tree = buildMerkleTree([{ index: 0, claimant, amount }]);
      const campaignId = "ab".repeat(32);
      const datum = {
        campaignId,
        creator: VKH_A,
        rewardPolicy: "",
        rewardAssetName: "",
        merkleRoot: tree.root,
        claimedBitmap: "",
        totalClaimed: 0n,
        deadline: 9_999_999_999_999n,
        vestingDurationMs: 0n,
      };
      // Funded with exactly the promised total and no reserve.
      const campaignUtxo = {
        input: { txHash: "cd".repeat(32), outputIndex: 0 },
        output: {
          address: campaignAddress,
          amount: [
            { unit: "lovelace", quantity: amount.toString() },
            { unit: campaignPolicyId + campaignId, quantity: "1" },
          ],
          plutusData: serializeData(encodeCampaignDatum(datum)),
        },
      };
      await expect(
        contract.claimReward({
          campaignUtxo,
          index: 0,
          amount,
          proof: tree.getProof(0),
          claimantAddress: CLAIMANT_ADDR,
        }),
      ).rejects.toThrow(/min-ADA/);
    },
  );
});
