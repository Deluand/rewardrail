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
  // The devnet faucet spends its own UTxOs, so back-to-back top-ups can
  // collide; wait for each to land and retry a refused one.
  const topup = async (ada: string, expected: number) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        break;
      } catch (e) {
        if (attempt >= 10) throw e;
        await wait(1500);
      }
    }
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= expected,
    );
  };
  await topup("10", 1); // collateral
  await topup("10000", 2); // funds
  return { wallet, address, words };
}

async function chainNowMs(provider: YaciProvider): Promise<number> {
  const latest = await provider.get("blocks/latest");
  return Number(latest.time) * 1000;
}

(canRun ? describe : describe.skip)(
  "RewardRail round-trip on a Yaci devnet",
  () => {
    it(
      "deploys settings, charges the protocol fee, claims via Merkle proof, blocks double-claim, tops up, pauses claims, and closes after deadline",
      async () => {
        const provider = new YaciProvider(indexerUrl, adminUrl);
        const admin = await createFundedWallet(provider);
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

        // 0. Admin deploys ContractsLibrary settings: Merkl-style pricing,
        //    admin as treasury, admin's staking key for campaign UTxOs.
        const { builtTx: deployTx, deployment } = await new RewardRailContract({
          provider,
          network,
          wallet: admin.wallet,
        }).deploySettings({ applyDelayMs: 0n });
        await deployTx.sign();
        await deployTx.submit();
        await confirmed(provider, deployTx.txHash);
        expect(deployment.stakeKeyHash).toMatch(/^[0-9a-f]{56}$/);

        const contractFor = (wallet: MeshWallet) =>
          new RewardRailContract({ provider, network, wallet, deployment });
        const adminContract = contractFor(admin.wallet);
        const creatorContract = contractFor(creator.wallet);
        const aliceContract = contractFor(alice.wallet);

        const adminVkh = addressToPaymentVkh(admin.address);
        const settings = await creatorContract.getSettings();
        expect(settings?.datum.current.feeCollector).toBe(adminVkh);
        expect(settings?.datum.current.paused).toBe(false);

        const aliceVkh = addressToPaymentVkh(alice.address);
        const creatorVkh = addressToPaymentVkh(creator.address);
        const { campaignAddress } = creatorContract.getScripts();
        const treasuryOutputs = async (txHash: string, campaignId: string) =>
          (await provider.fetchUTxOs(txHash)).filter(
            (u) =>
              u.output.address !== campaignAddress &&
              addressOrNull(u.output.address) === adminVkh &&
              u.output.plutusData !== undefined &&
              u.output.plutusData.includes(campaignId),
          );

        // 1. Build a 2-leaf blake2b_256 Merkle tree.
        const tree = buildMerkleTree([
          { index: 0, claimant: aliceVkh, amount: 5_000_000n },
          { index: 1, claimant: creatorVkh, amount: 7_000_000n },
        ]);

        // Deadline slightly in the past relative to the latest block, so Close
        // can also be exercised in the same run without sleeping.
        const blockTimeMs = BigInt(await chainNowMs(provider));
        const deadline = blockTimeMs - 5_000n;

        // 2. Create & fund a 20 ADA campaign; the treasury gets the 5 ADA
        //    minimum fee (3% of ~23 ADA is below it), tagged with the id.
        const { builtTx: createTx, campaignId, fee } =
          await creatorContract.createCampaign({
            merkleRoot: tree.root,
            rewardAmount: 20_000_000n,
            deadline,
            vestingDurationMs: 0n,
          });
        expect(fee.lovelace).toBe(5_000_000n);
        await createTx.sign();
        await createTx.submit();
        await confirmed(provider, createTx.txHash);

        const campUtxo1 = await creatorContract.getCampaignUtxo(createTx.txHash);
        expect(campUtxo1, "campaign UTxO should exist after creation").toBeDefined();
        expect(campUtxo1!.output.address).toBe(campaignAddress);
        const datum1 = decodeCampaignDatum(campUtxo1!.output.plutusData!);
        expect(datum1.campaignId).toBe(campaignId);
        expect(datum1.claimedBitmap).toBe("");
        expect(datum1.totalClaimed).toBe(0n);
        const feeOut = await treasuryOutputs(createTx.txHash, campaignId);
        expect(feeOut.length).toBe(1);
        expect(feeOut[0]!.output.amount.find((a) => a.unit === "lovelace")?.quantity).toBe(
          "5000000",
        );
        const listed = await aliceContract.fetchCampaigns();
        expect(listed.map((c) => c.datum.campaignId)).toContain(campaignId);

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

        // 5. Creator updates the root, resets the bitmap and tops up 5 ADA;
        //    the top-up pays the fee too.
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
        expect((await treasuryOutputs(updateTx.txHash, campaignId)).length).toBe(1);

        const campUtxo3 = await creatorContract.getCampaignUtxo(updateTx.txHash);
        expect(campUtxo3).toBeDefined();
        const datum3 = decodeCampaignDatum(campUtxo3!.output.plutusData!);
        expect(datum3.merkleRoot).toBe(tree2.root);
        expect(datum3.claimedBitmap).toBe("");

        // 6. Governance pause through ContractsLibrary settings: propose, wait
        //    out the timelock, apply. Claims then stop.
        const current = settings!.datum.current;
        const { builtTx: proposeTx, appliableFromMs } = await adminContract.proposeSettings(
          { ...current, paused: true },
          { nowMs: await chainNowMs(provider), validForMs: 10_000 },
        );
        await proposeTx.sign();
        await proposeTx.submit();
        await confirmed(provider, proposeTx.txHash);
        await poll(
          () => chainNowMs(provider),
          (now) => BigInt(now) >= appliableFromMs + 3_000n,
          90,
        );
        const applyTx = await adminContract.applySettings({ nowMs: await chainNowMs(provider) });
        await applyTx.sign();
        await applyTx.submit();
        await confirmed(provider, applyTx.txHash);
        expect((await creatorContract.getSettings())?.datum.current.paused).toBe(true);

        await expect(
          aliceContract.claimReward({
            campaignUtxo: campUtxo3!,
            index: 0,
            amount: 3_000_000n,
            proof: tree2.getProof(0),
          }),
        ).rejects.toThrow(/paused/);

        // 7. Closing is never paused: the creator closes after the deadline,
        //    burning the thread NFT and recovering the funds.
        const closeTx = await creatorContract.closeCampaign(
          campUtxo3!,
          BigInt(await chainNowMs(provider)),
        );
        await closeTx.sign();
        await closeTx.submit();
        await confirmed(provider, closeTx.txHash);
        expect(closeTx.txHash).toMatch(/^[0-9a-f]{64}$/);
      },
      300_000,
    );
  },
);

function addressOrNull(address: string): string | null {
  try {
    return addressToPaymentVkh(address);
  } catch {
    return null;
  }
}
