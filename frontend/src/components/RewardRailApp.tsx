"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BlockfrostProvider, BrowserWallet } from "@meshsdk/core";
import {
  addressToPaymentVkh,
  buildMerkleTree,
  CampaignOnChain,
  hasBundledBlueprint,
  isClaimed,
  RewardEntry,
  RewardRailContract,
  RewardRailScripts,
} from "rewardrail-off-chain";
import { ChainBackedWallet, waitForConfirmation } from "@/lib/lace-wallet";

const CARDANOSCAN_PREPROD = "https://preprod.cardanoscan.io";
const MANIFEST_STORAGE_KEY = "rewardrail_manifests_v1";

type ProviderStatus = {
  connected: boolean;
  provider?: string;
  network?: string;
  height?: number | null;
  epoch?: number | null;
  error?: string;
};

type RecipientRow = {
  addressOrVkh: string;
  amountAda: string;
};

type StoredManifest = {
  campaignId: string;
  merkleRoot: string;
  entries: { index: number; claimant: string; amount: string }[];
};

function formatAda(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  return `${whole}.${frac} tADA`;
}

function shortHex(hex: string, head = 10, tail = 8): string {
  if (hex.length <= head + tail + 3) return hex;
  return `${hex.slice(0, head)}...${hex.slice(-tail)}`;
}

function resolveVkh(input: string): string {
  const trimmed = input.trim();
  if (/^[0-9a-fA-F]{56}$/.test(trimmed)) return trimmed.toLowerCase();
  return addressToPaymentVkh(trimmed);
}

function loadManifests(): Record<string, StoredManifest> {
  try {
    const raw = localStorage.getItem(MANIFEST_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, StoredManifest>) : {};
  } catch {
    return {};
  }
}

function saveManifest(m: StoredManifest) {
  const all = loadManifests();
  all[m.campaignId] = m;
  localStorage.setItem(MANIFEST_STORAGE_KEY, JSON.stringify(all));
}

export default function RewardRailApp() {
  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [installedWallets, setInstalledWallets] = useState<
    { id: string; name: string }[]
  >([]);
  const [wallet, setWallet] = useState<ChainBackedWallet | null>(null);
  const [walletName, setWalletName] = useState<string>("");
  const [walletAddress, setWalletAddress] = useState<string>("");
  const [walletVkh, setWalletVkh] = useState<string>("");
  const [walletLovelace, setWalletLovelace] = useState<bigint>(0n);

  const [scripts, setScripts] = useState<RewardRailScripts | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignOnChain[]>([]);
  const [loadingCampaigns, setLoadingCampaigns] = useState(false);

  const [activeTab, setActiveTab] = useState<"explore" | "create">("explore");
  const [manifests, setManifests] = useState<Record<string, StoredManifest>>({});
  const [manifestInput, setManifestInput] = useState<Record<string, string>>({});

  // Create campaign form state
  const [recipients, setRecipients] = useState<RecipientRow[]>([
    { addressOrVkh: "", amountAda: "5" },
  ]);
  const [fundAda, setFundAda] = useState<string>("10");
  const [deadlineHours, setDeadlineHours] = useState<string>("24");
  const [vestingMinutes, setVestingMinutes] = useState<string>("0");

  // Feedback banner
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<{ label: string; txHash: string } | null>(
    null,
  );

  // Relative URL "/api/blockfrost" routes through our Next.js server-side proxy
  // (no CORS issues, and DEMETER_API_KEY stays safely on the server).
  const provider = useMemo(() => new BlockfrostProvider("/api/blockfrost"), []);

  // Derive Preprod script addresses purely from bundled blueprint.
  useEffect(() => {
    if (!hasBundledBlueprint()) return;
    const readOnly = new RewardRailContract({
      provider,
      network: "preprod",
      wallet: undefined as never,
    });
    setScripts(readOnly.getScripts());
    setManifests(loadManifests());
  }, [provider]);

  // Check Preprod provider health and installed CIP-30 wallets.
  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((data: ProviderStatus) => setStatus(data))
      .catch((e) =>
        setStatus({ connected: false, error: String(e) }),
      );

    try {
      const wallets = BrowserWallet.getInstalledWallets();
      setInstalledWallets(wallets.map((w) => ({ id: w.id, name: w.name })));
    } catch {
      setInstalledWallets([]);
    }
  }, []);

  const refreshCampaigns = useCallback(async () => {
    if (!hasBundledBlueprint()) return;
    setLoadingCampaigns(true);
    try {
      const readOnly = new RewardRailContract({
        provider,
        network: "preprod",
        wallet: undefined as never,
      });
      const list = await readOnly.fetchCampaigns();
      setCampaigns(list);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Failed to fetch Preprod campaigns",
      );
    } finally {
      setLoadingCampaigns(false);
    }
  }, [provider]);

  useEffect(() => {
    if (status?.connected) {
      void refreshCampaigns();
    }
  }, [status?.connected, refreshCampaigns]);

  const connectWallet = async (walletId: string, name: string) => {
    setError(null);
    setBusy(`Connecting ${name}...`);
    try {
      const enabled = await ChainBackedWallet.connect(walletId, name, provider);
      const netId = await enabled.getNetworkId();
      if (netId !== 0) {
        throw new Error(
          `Wallet is on mainnet (networkId=${netId}). Please switch ${name} to Cardano Preprod.`,
        );
      }
      const addr = await enabled.getChangeAddress();
      const vkh = addressToPaymentVkh(addr);
      const lovelace = await enabled.getLovelace();

      setWallet(enabled);
      setWalletName(name);
      setWalletAddress(addr);
      setWalletVkh(vkh);
      setWalletLovelace(lovelace);

      // Pre-fill first recipient row with connected wallet for easy PoC testing.
      setRecipients((prev) =>
        prev.length === 1 && prev[0]!.addressOrVkh === ""
          ? [{ addressOrVkh: addr, amountAda: prev[0]!.amountAda }]
          : prev,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to connect wallet");
    } finally {
      setBusy(null);
    }
  };

  // After a submit, wait until the tx is in a block before refreshing, so the
  // next transaction is built from UTxOs that no longer include spent inputs.
  const confirmAndRefresh = async (txHash: string) => {
    setBusy("Waiting for the transaction to be confirmed on Preprod (~20-60s)...");
    const confirmed = await waitForConfirmation(provider, txHash);
    if (!confirmed) {
      setError(
        "The transaction was submitted but is not confirmed yet. Wait a minute and press “Refresh On-Chain State” before the next action.",
      );
    }
    await refreshCampaigns();
    if (wallet) {
      try {
        setWalletLovelace(await wallet.getLovelace());
      } catch {
        // balance display only
      }
    }
  };

  // Live Merkle tree preview for the Create Campaign form.
  const merklePreview = useMemo(() => {
    try {
      const entries: RewardEntry[] = recipients.map((r, index) => {
        const claimant = resolveVkh(r.addressOrVkh);
        const adaNum = Number(r.amountAda);
        if (!Number.isFinite(adaNum) || adaNum <= 0) {
          throw new Error(`Row ${index}: amount must be > 0`);
        }
        return {
          index,
          claimant,
          amount: BigInt(Math.round(adaNum * 1_000_000)),
        };
      });
      const tree = buildMerkleTree(entries);
      const totalRewards = entries.reduce((sum, e) => sum + e.amount, 0n);
      return { ok: true as const, tree, entries, totalRewards };
    } catch (e) {
      return {
        ok: false as const,
        error: e instanceof Error ? e.message : "Invalid recipients",
      };
    }
  }, [recipients]);

  const fundLovelaceInput = (() => {
    const n = Number(fundAda);
    return Number.isFinite(n) && n > 0 ? BigInt(Math.round(n * 1_000_000)) : 0n;
  })();
  const fundingError = !merklePreview.ok
    ? null
    : fundLovelaceInput < 2_000_000n
      ? "Campaign funding must be at least 2 tADA."
      : fundLovelaceInput < merklePreview.totalRewards
        ? `Funding (${formatAda(fundLovelaceInput)}) is less than the rewards promised to recipients (${formatAda(merklePreview.totalRewards)}): the last claimants would not be paid.`
        : null;

  const handleCreateCampaign = async () => {
    if (!wallet) {
      setError("Connect a Preprod CIP-30 wallet (e.g. Lace) first.");
      return;
    }
    if (!merklePreview.ok) {
      setError(merklePreview.error);
      return;
    }
    if (fundingError) {
      setError(fundingError);
      return;
    }
    setError(null);
    setLastTx(null);
    setBusy("Building & signing CreateCampaign transaction...");

    try {
      const contract = new RewardRailContract({
        provider,
        network: "preprod",
        wallet,
      });

      const fundLovelace = fundLovelaceInput;

      const deadlineMs =
        BigInt(Date.now()) +
        BigInt(Math.max(1, Math.round(Number(deadlineHours) * 3600))) * 1000n;
      const vestingDurationMs =
        BigInt(Math.max(0, Math.round(Number(vestingMinutes) * 60))) * 1000n;

      const { builtTx, campaignId } = await contract.createCampaign({
        merkleRoot: merklePreview.tree.root,
        rewardAmount: fundLovelace,
        deadline: deadlineMs,
        vestingDurationMs,
      });

      await builtTx.sign();
      setBusy("Submitting transaction to Cardano Preprod...");
      await builtTx.submit();

      const manifest: StoredManifest = {
        campaignId,
        merkleRoot: merklePreview.tree.root,
        entries: merklePreview.entries.map((e) => ({
          index: e.index,
          claimant: e.claimant,
          amount: e.amount.toString(),
        })),
      };
      saveManifest(manifest);
      setManifests(loadManifests());

      setLastTx({ label: "Campaign Created on Preprod", txHash: builtTx.txHash });
      setActiveTab("explore");
      await confirmAndRefresh(builtTx.txHash);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create campaign");
    } finally {
      setBusy(null);
    }
  };

  const handleImportManifest = (campaignId: string, expectedRoot: string) => {
    setError(null);
    try {
      const raw = manifestInput[campaignId] ?? "";
      const parsed = JSON.parse(raw) as {
        index: number;
        claimant: string;
        amount?: string | number;
        amountAda?: number;
      }[];
      const entries: RewardEntry[] = parsed.map((row) => ({
        index: Number(row.index),
        claimant: resolveVkh(row.claimant),
        amount:
          row.amount !== undefined
            ? BigInt(row.amount)
            : BigInt(Math.round(Number(row.amountAda) * 1_000_000)),
      }));
      const tree = buildMerkleTree(entries);
      if (tree.root !== expectedRoot.toLowerCase()) {
        throw new Error(
          `Computed Merkle root (${shortHex(tree.root)}) does not match on-chain root (${shortHex(expectedRoot)}).`,
        );
      }
      saveManifest({
        campaignId,
        merkleRoot: tree.root,
        entries: entries.map((e) => ({
          index: e.index,
          claimant: e.claimant,
          amount: e.amount.toString(),
        })),
      });
      setManifests(loadManifests());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Invalid distribution JSON");
    }
  };

  const handleClaim = async (campaign: CampaignOnChain) => {
    if (!wallet || !walletVkh) {
      setError("Connect your Preprod CIP-30 wallet first.");
      return;
    }
    const manifest = manifests[campaign.datum.campaignId];
    if (!manifest) {
      setError("Load the campaign's distribution JSON first to build your Merkle proof.");
      return;
    }

    setError(null);
    setLastTx(null);
    setBusy("Computing blake2b_256 Merkle proof & building Claim tx...");

    try {
      const entries: RewardEntry[] = manifest.entries.map((e) => ({
        index: e.index,
        claimant: e.claimant,
        amount: BigInt(e.amount),
      }));
      const myEntry = entries.find((e) => e.claimant === walletVkh);
      if (!myEntry) {
        throw new Error(
          `Connected wallet VKH (${shortHex(walletVkh)}) is not in this campaign's Merkle tree.`,
        );
      }
      const tree = buildMerkleTree(entries);
      const proof = tree.getProof(myEntry.index);

      const contract = new RewardRailContract({
        provider,
        network: "preprod",
        wallet,
      });

      const builtTx = await contract.claimReward({
        campaignUtxo: campaign.utxo,
        index: myEntry.index,
        amount: myEntry.amount,
        proof,
        claimantAddress: walletAddress,
      });

      await builtTx.sign();
      setBusy("Submitting Claim transaction to Cardano Preprod...");
      await builtTx.submit();

      setLastTx({ label: "Reward Claimed on Preprod", txHash: builtTx.txHash });
      await confirmAndRefresh(builtTx.txHash);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Claim failed");
    } finally {
      setBusy(null);
    }
  };

  const handleClose = async (campaign: CampaignOnChain) => {
    if (!wallet) return;
    setError(null);
    setLastTx(null);
    setBusy("Closing expired campaign & burning thread NFT...");
    try {
      const contract = new RewardRailContract({
        provider,
        network: "preprod",
        wallet,
      });
      const builtTx = await contract.closeCampaign(campaign.utxo);
      await builtTx.sign();
      await builtTx.submit();
      setLastTx({ label: "Campaign Closed on Preprod", txHash: builtTx.txHash });
      await confirmAndRefresh(builtTx.txHash);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Close failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="max-w-5xl mx-auto px-4 py-8 space-y-6">
      {/* Header */}
      <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-white">
              RewardRail
            </h1>
            <span className="text-xs font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              Cardano Preprod · Plutus V3
            </span>
          </div>
          <p className="text-sm text-slate-400 mt-1">
            Verifiable <code className="text-slate-300">blake2b_256</code> Merkle
            reward campaigns with bitmap anti-double-claim &amp;{" "}
            <code className="text-slate-300">ContractsLibrary</code> linear vesting.
          </p>
        </div>

        {/* Wallet Connect */}
        <div className="flex flex-wrap items-center gap-2">
          {wallet ? (
            <div className="rounded-lg bg-slate-900 border border-slate-700 px-3 py-2 text-xs">
              <div className="flex items-center justify-between gap-3">
                <span className="font-semibold text-emerald-400">
                  {walletName}
                </span>
                <span className="text-slate-300 font-mono">
                  {formatAda(walletLovelace)}
                </span>
              </div>
              <div className="text-slate-400 font-mono mt-0.5">
                {shortHex(walletAddress, 14, 8)}
              </div>
            </div>
          ) : installedWallets.length > 0 ? (
            installedWallets.map((w) => (
              <button
                key={w.id}
                onClick={() => void connectWallet(w.id, w.name)}
                disabled={busy !== null}
                className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white transition"
              >
                Connect {w.name}
              </button>
            ))
          ) : (
            <span className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
              No CIP-30 wallet detected (install Lace on Preprod)
            </span>
          )}
        </div>
      </header>

      {/* Provider & Preprod Script Addresses */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-1.5">
          <div className="font-semibold text-slate-300 uppercase tracking-wider text-[11px]">
            Preprod Provider Status
          </div>
          {status?.connected ? (
            <div className="text-emerald-400">
              ● Connected via <span className="font-mono">{status.provider}</span>{" "}
              ({status.network}) — Block{" "}
              <span className="font-mono">#{status.height}</span> · Epoch{" "}
              <span className="font-mono">{status.epoch}</span>
            </div>
          ) : (
            <div className="text-rose-400">
              ● {status?.error ?? "Checking Preprod provider..."}
            </div>
          )}
        </div>

        <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-1.5">
          <div className="font-semibold text-slate-300 uppercase tracking-wider text-[11px]">
            On-Chain Contracts (Preprod)
          </div>
          {scripts ? (
            <div className="space-y-1 font-mono text-[11px]">
              <div>
                <span className="text-slate-400">Campaign Policy: </span>
                <a
                  href={`${CARDANOSCAN_PREPROD}/tokenPolicy/${scripts.campaignPolicyId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-indigo-400 hover:underline"
                >
                  {shortHex(scripts.campaignPolicyId, 12, 8)}
                </a>
              </div>
              <div>
                <span className="text-slate-400">Campaign Script: </span>
                <a
                  href={`${CARDANOSCAN_PREPROD}/address/${scripts.campaignAddress}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-indigo-400 hover:underline"
                >
                  {shortHex(scripts.campaignAddress, 16, 8)}
                </a>
              </div>
              <div>
                <span className="text-slate-400">Vesting Script:  </span>
                <a
                  href={`${CARDANOSCAN_PREPROD}/address/${scripts.vestingAddress}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-indigo-400 hover:underline"
                >
                  {shortHex(scripts.vestingAddress, 16, 8)}
                </a>
              </div>
            </div>
          ) : (
            <div className="text-amber-300">
              Blueprint not bundled — run <code>just build</code> first.
            </div>
          )}
        </div>
      </section>

      {/* Banners */}
      {busy && (
        <div className="rounded-lg bg-indigo-500/15 border border-indigo-500/30 px-4 py-3 text-sm text-indigo-200">
          {busy}
        </div>
      )}
      {error && (
        <div className="rounded-lg bg-rose-500/15 border border-rose-500/30 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}
      {lastTx && (
        <div className="rounded-lg bg-emerald-500/15 border border-emerald-500/30 px-4 py-3 text-sm text-emerald-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            ✓ <strong>{lastTx.label}</strong> —{" "}
            <code className="font-mono text-xs">{shortHex(lastTx.txHash, 14, 10)}</code>
          </span>
          <a
            href={`${CARDANOSCAN_PREPROD}/transaction/${lastTx.txHash}`}
            target="_blank"
            rel="noreferrer"
            className="underline font-medium text-emerald-300"
          >
            Verify on Preprod Cardanoscan →
          </a>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex items-center justify-between border-b border-slate-800">
        <div className="flex gap-2">
          <button
            onClick={() => setActiveTab("explore")}
            className={`px-4 py-2.5 text-sm font-medium border-b-2 transition ${
              activeTab === "explore"
                ? "border-indigo-500 text-white"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            Live Preprod Campaigns ({campaigns.length})
          </button>
          <button
            onClick={() => setActiveTab("create")}
            className={`px-4 py-2.5 text-sm font-medium border-b-2 transition ${
              activeTab === "create"
                ? "border-indigo-500 text-white"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            + Create &amp; Fund Campaign
          </button>
        </div>

        {activeTab === "explore" && (
          <button
            onClick={() => void refreshCampaigns()}
            disabled={loadingCampaigns}
            className="text-xs px-3 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-50"
          >
            {loadingCampaigns ? "Refreshing..." : "Refresh On-Chain State"}
          </button>
        )}
      </div>

      {/* TAB 1: Live Campaigns & Claim */}
      {activeTab === "explore" && (
        <section className="space-y-4">
          {campaigns.length === 0 ? (
            <div className="rounded-xl bg-slate-900/50 border border-slate-800 p-8 text-center text-slate-400 text-sm">
              {loadingCampaigns
                ? "Querying Cardano Preprod..."
                : "No live campaigns found at the script address yet. Switch to “Create & Fund Campaign” to deploy one on Preprod."}
            </div>
          ) : (
            campaigns.map((c) => {
              const cid = c.datum.campaignId;
              const manifest = manifests[cid];
              const myEntry =
                manifest && walletVkh
                  ? manifest.entries.find((e) => e.claimant === walletVkh)
                  : undefined;
              const alreadyClaimed =
                myEntry !== undefined &&
                isClaimed(c.datum.claimedBitmap, myEntry.index);
              const isCreator = walletVkh !== "" && walletVkh === c.datum.creator;
              const isExpired = BigInt(Date.now()) > c.datum.deadline;

              return (
                <div
                  key={cid}
                  className="rounded-xl bg-slate-900/70 border border-slate-800 p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-xs text-slate-400">Campaign ID (Thread NFT)</div>
                      <div className="font-mono text-sm text-white">
                        {shortHex(cid, 16, 12)}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2 text-xs">
                      <span className="px-2.5 py-1 rounded-md bg-slate-800 text-slate-200 font-mono">
                        Remaining: {formatAda(c.remainingReward)}
                      </span>
                      <span className="px-2.5 py-1 rounded-md bg-slate-800 text-slate-300 font-mono">
                        Claimed: {formatAda(c.datum.totalClaimed)}
                      </span>
                      <span className="px-2.5 py-1 rounded-md bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                        {c.datum.vestingDurationMs === 0n
                          ? "Instant Payout"
                          : `Linear Vesting (${Number(c.datum.vestingDurationMs) / 60000}m)`}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono bg-slate-950/60 rounded-lg p-3 border border-slate-800/80">
                    <div>
                      <span className="text-slate-500 block">Merkle Root</span>
                      <span className="text-slate-300">
                        {shortHex(c.datum.merkleRoot, 14, 10)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Claimed Bitmap</span>
                      <span className="text-slate-300">
                        {c.datum.claimedBitmap === ""
                          ? "0x (no claims yet)"
                          : `0x${c.datum.claimedBitmap}`}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Deadline</span>
                      <span className="text-slate-300">
                        {new Date(Number(c.datum.deadline)).toLocaleString()}
                      </span>
                    </div>
                  </div>

                  {/* Claim or Import Manifest */}
                  {manifest ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="text-xs text-slate-300">
                        {!wallet ? (
                          "Connect your Preprod wallet to check eligibility."
                        ) : !myEntry ? (
                          <span className="text-slate-400">
                            Connected wallet is not in this campaign&apos;s distribution ({manifest.entries.length} recipients).
                          </span>
                        ) : alreadyClaimed ? (
                          <span className="text-emerald-400 font-medium">
                            ✓ Already claimed (bitmap bit #{myEntry.index} is set to 1 — double-claim blocked on-chain).
                          </span>
                        ) : (
                          <span className="text-emerald-300">
                            Eligible for{" "}
                            <strong>{formatAda(BigInt(myEntry.amount))}</strong>{" "}
                            (leaf #{myEntry.index})
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <button
                          onClick={() => {
                            void navigator.clipboard.writeText(
                              JSON.stringify(manifest.entries, null, 2),
                            );
                          }}
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300"
                        >
                          Copy Distribution JSON
                        </button>
                        {myEntry && !alreadyClaimed && (
                          <button
                            onClick={() => void handleClaim(c)}
                            disabled={busy !== null}
                            className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white"
                          >
                            Claim Reward on Preprod
                          </button>
                        )}
                        {isCreator && isExpired && (
                          <button
                            onClick={() => void handleClose(c)}
                            disabled={busy !== null}
                            className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-xs font-semibold text-white"
                          >
                            Close &amp; Reclaim
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2 pt-1">
                      <label className="block text-xs text-slate-400">
                        Paste distribution JSON (verified against on-chain Merkle root) to claim:
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          placeholder='[{"index":0,"claimant":"addr_test1...","amountAda":5}]'
                          value={manifestInput[cid] ?? ""}
                          onChange={(e) =>
                            setManifestInput((prev) => ({
                              ...prev,
                              [cid]: e.target.value,
                            }))
                          }
                          className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs font-mono text-slate-200"
                        />
                        <button
                          onClick={() =>
                            handleImportManifest(cid, c.datum.merkleRoot)
                          }
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white"
                        >
                          Verify &amp; Load
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </section>
      )}

      {/* TAB 2: Create & Fund Campaign */}
      {activeTab === "create" && (
        <section className="rounded-xl bg-slate-900/70 border border-slate-800 p-6 space-y-5">
          <div>
            <h2 className="text-lg font-semibold text-white">
              Create &amp; Fund a RewardRail Campaign (Preprod)
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Builds a <code className="text-slate-300">blake2b_256</code> Merkle
              tree in your browser, mints a one-shot Thread NFT, and locks tADA
              rewards at the Aiken Plutus V3 campaign validator.
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-300">
                Eligible Recipients (Merkle Leaves)
              </label>
              <button
                onClick={() =>
                  setRecipients((r) => [
                    ...r,
                    { addressOrVkh: "", amountAda: "5" },
                  ])
                }
                className="text-xs text-indigo-400 hover:text-indigo-300"
              >
                + Add Recipient
              </button>
            </div>

            {recipients.map((row, idx) => (
              <div key={idx} className="flex gap-2 items-center">
                <span className="text-xs font-mono text-slate-500 w-6">
                  #{idx}
                </span>
                <input
                  type="text"
                  placeholder="addr_test1... or 56-char payment VKH"
                  value={row.addressOrVkh}
                  onChange={(e) =>
                    setRecipients((prev) =>
                      prev.map((item, i) =>
                        i === idx
                          ? { ...item, addressOrVkh: e.target.value }
                          : item,
                      ),
                    )
                  }
                  className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs font-mono text-slate-200"
                />
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={row.amountAda}
                  onChange={(e) =>
                    setRecipients((prev) =>
                      prev.map((item, i) =>
                        i === idx
                          ? { ...item, amountAda: e.target.value }
                          : item,
                      ),
                    )
                  }
                  className="w-24 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs font-mono text-slate-200"
                />
                <span className="text-xs text-slate-400">tADA</span>
                {recipients.length > 1 && (
                  <button
                    onClick={() =>
                      setRecipients((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="text-xs text-rose-400 hover:text-rose-300 px-1"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Total Campaign Funding (tADA)
              </label>
              <input
                type="number"
                min="2"
                value={fundAda}
                onChange={(e) => setFundAda(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm font-mono text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Deadline (hours from now)
              </label>
              <input
                type="number"
                min="1"
                value={deadlineHours}
                onChange={(e) => setDeadlineHours(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm font-mono text-white"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Linear Vesting (minutes, 0 = instant)
              </label>
              <input
                type="number"
                min="0"
                value={vestingMinutes}
                onChange={(e) => setVestingMinutes(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm font-mono text-white"
              />
            </div>
          </div>

          {/* Live Merkle Root Preview */}
          <div className="rounded-lg bg-slate-950 border border-slate-800 p-3 text-xs font-mono">
            <span className="text-slate-500 block mb-1">
              Computed blake2b_256 Merkle Root
            </span>
            {merklePreview.ok ? (
              <span className="text-emerald-400 break-all">
                {merklePreview.tree.root}
              </span>
            ) : (
              <span className="text-amber-300">{merklePreview.error}</span>
            )}
            {merklePreview.ok && (
              <span className="text-slate-400 block mt-2">
                Total promised to recipients: {formatAda(merklePreview.totalRewards)}
              </span>
            )}
            {fundingError && (
              <span className="text-amber-300 block mt-1">{fundingError}</span>
            )}
          </div>

          <button
            onClick={() => void handleCreateCampaign()}
            disabled={!wallet || !merklePreview.ok || fundingError !== null || busy !== null}
            className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-semibold text-white transition"
          >
            {wallet
              ? "Create & Fund Campaign on Preprod"
              : "Connect Preprod Wallet First"}
          </button>
        </section>
      )}
    </main>
  );
}
