import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  addressToPaymentVkh,
  decodeCampaignDatum,
  hasBundledBlueprint,
  RewardRailContract,
} from "./contract.js";
import { buildMerkleTree } from "./merkle.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test against a real local Yaci DevKit devnet:
//   CreateCampaign -> Claim (with Merkle proof + bitmap) -> Double-claim blocked
//   -> UpdateRoot + TopUp -> Close (after deadline, burns thread NFT).

for (const path of ["../.env.local", "../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet =
  (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("RewardRail round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

async function createFundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10"); // collateral
  await provider.addressTopup(address, "10000"); // funds
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return { wallet, address, words };
}

(canRun ? describe : describe.skip)(
  "RewardRail round-trip on a Yaci devnet",
  () => {
    it(
      "creates a campaign, claims via Merkle proof, blocks double-claim, updates root, and closes after deadline",
      async () => {
        const provider = new YaciProvider(indexerUrl, adminUrl);
        const creator = await createFundedWallet(provider);
        const alice = await createFundedWallet(provider);

        const network = await resolveNetwork(
          {
            network: "preprod",
            networkId: 0,
            provider: { kind: "yaci", url: indexerUrl, adminUrl },
            mnemonic: creator.words,
          },
          provider,
        );

        const creatorContract = new RewardRailContract({
          provider,
          network,
          wallet: creator.wallet,
        });
        const aliceContract = new RewardRailContract({
          provider,
          network,
          wallet: alice.wallet,
        });

        const aliceVkh = addressToPaymentVkh(alice.address);
        const creatorVkh = addressToPaymentVkh(creator.address);

        // 1. Build a 2-leaf blake2b_256 Merkle tree.
        const tree = buildMerkleTree([
          { index: 0, claimant: aliceVkh, amount: 5_000_000n },
          { index: 1, claimant: creatorVkh, amount: 7_000_000n },
        ]);

        // Set deadline slightly in the past relative to latest block so Close can
        // also be exercised in the same E2E run without sleeping.
        const latestBlock = await provider.get("blocks/latest");
        const blockTimeMs = BigInt(Number(latestBlock.time) * 1000);
        const deadline = blockTimeMs - 5_000n;

        // 2. Create & fund a 20 ADA campaign.
        const { builtTx: createTx, campaignId } =
          await creatorContract.createCampaign({
            merkleRoot: tree.root,
            rewardAmount: 20_000_000n,
            deadline,
            vestingDurationMs: 0n,
          });
        await createTx.sign();
        await createTx.submit();
        await confirmed(provider, createTx.txHash);

        const campUtxo1 = await creatorContract.getCampaignUtxo(createTx.txHash);
        expect(campUtxo1, "campaign UTxO should exist after creation").toBeDefined();
        const datum1 = decodeCampaignDatum(campUtxo1!.output.plutusData!);
        expect(datum1.campaignId).toBe(campaignId);
        expect(datum1.claimedBitmap).toBe("");
        expect(datum1.totalClaimed).toBe(0n);

        // 3. Alice claims index 0 (5 ADA) using her blake2b_256 Merkle proof.
        const claimTx = await aliceContract.claimReward({
          campaignUtxo: campUtxo1!,
          index: 0,
          amount: 5_000_000n,
          proof: tree.getProof(0),
        });
        await claimTx.sign();
        await claimTx.submit();
        await confirmed(provider, claimTx.txHash);

        const campUtxo2 = await aliceContract.getCampaignUtxo(claimTx.txHash);
        expect(campUtxo2, "continuing campaign UTxO should exist after claim").toBeDefined();
        const datum2 = decodeCampaignDatum(campUtxo2!.output.plutusData!);
        expect(datum2.claimedBitmap).toBe("80");
        expect(datum2.totalClaimed).toBe(5_000_000n);

        // 4. Double-claim by Alice must be rejected (bitmap bit 0 is set).
        await expect(
          aliceContract.claimReward({
            campaignUtxo: campUtxo2!,
            index: 0,
            amount: 5_000_000n,
            proof: tree.getProof(0),
          }),
        ).rejects.toThrow(/already been claimed/);

        // 5. Creator updates Merkle root + tops up 5 ADA + resets bitmap.
        const tree2 = buildMerkleTree([
          { index: 0, claimant: aliceVkh, amount: 3_000_000n },
        ]);
        const updateTx = await creatorContract.updateRoot({
          campaignUtxo: campUtxo2!,
          newMerkleRoot: tree2.root,
          resetBitmap: true,
          topUpAmount: 5_000_000n,
        });
        await updateTx.sign();
        await updateTx.submit();
        await confirmed(provider, updateTx.txHash);

        const campUtxo3 = await creatorContract.getCampaignUtxo(updateTx.txHash);
        expect(campUtxo3).toBeDefined();
        const datum3 = decodeCampaignDatum(campUtxo3!.output.plutusData!);
        expect(datum3.merkleRoot).toBe(tree2.root);
        expect(datum3.claimedBitmap).toBe("");

        // 6. Creator closes the campaign after deadline, burning the thread NFT.
        const closeTx = await creatorContract.closeCampaign(
          campUtxo3!,
          blockTimeMs,
        );
        await closeTx.sign();
        await closeTx.submit();
        await confirmed(provider, closeTx.txHash);
        expect(closeTx.txHash).toMatch(/^[0-9a-f]{64}$/);
      },
      180_000,
    );
  },
);
