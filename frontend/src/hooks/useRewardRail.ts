"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { BlockfrostProvider, BrowserWallet, serializeRewardAddress } from "@meshsdk/core";
import {
  addressToPaymentVkh,
  buildMerkleTree,
  fundingFee,
  hasBundledBlueprint,
  PREPROD_DEPLOYMENT,
  RewardRailContract,
  snapshotHolders,
  type CampaignOnChain,
  type FundingFee,
  type RewardEntry,
  type RewardRailDeployment,
  type RewardRailScripts,
  type SettingsState,
} from "rewardrail-off-chain";
import { ChainBackedWallet, WalletUnavailableError, waitForConfirmation } from "@/lib/lace-wallet";

const MANIFEST_STORAGE_KEY = "rewardrail_manifests_v1";

type BuiltTx = Awaited<ReturnType<RewardRailContract["claimReward"]>>;

export type ProviderStatus = {
  connected: boolean;
  provider?: string;
  network?: string;
  height?: number | null;
  epoch?: number | null;
  error?: string;
};

export type StakingStatus = {
  stakeAddress: string;
  registered: boolean;
  poolId: string | null;
  /** Lovelace delegated through this key (campaigns plus the key's own wallet). */
  controlled: bigint;
  /** Staking rewards earned so far, in lovelace. */
  rewards: bigint;
};

export type InstalledWallet = { id: string; name: string; icon: string };

export type ConnectedWallet = {
  api: ChainBackedWallet;
  name: string;
  icon: string;
  address: string;
  vkh: string;
  lovelace: bigint;
};

export type StoredManifest = {
  campaignId: string;
  merkleRoot: string;
  entries: { index: number; claimant: string; amount: string }[];
};

export type TxAction = "create" | "claim" | "close" | "governance";

/** Deployment published in the off-chain package (`PREPROD_DEPLOYMENT`). */
const DEPLOYMENT: RewardRailDeployment | undefined = PREPROD_DEPLOYMENT ?? undefined;
/** Where a fresh settings deployment is kept until it is published in the package. */
const NEW_DEPLOYMENT_KEY = "rewardrail_new_deployment_v1";

export type TxState =
  | { stage: "idle" }
  | { stage: "building" | "signing" | "submitting"; action: TxAction; amount?: bigint }
  | { stage: "confirming"; action: TxAction; amount?: bigint; txHash: string; since: number }
  | { stage: "confirmed" | "unconfirmed"; action: TxAction; amount?: bigint; txHash: string }
  | { stage: "failed"; action: TxAction; message: string };

export type CreateParams = {
  entries: RewardEntry[];
  merkleRoot: string;
  fundLovelace: bigint;
  deadlineMs: bigint;
  vestingDurationMs: bigint;
};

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

/** Resolve a bech32 address or a raw 56-hex payment key hash to a VKH. Throws on anything else. */
export function resolveVkh(input: string): string {
  const trimmed = input.trim();
  if (/^[0-9a-fA-F]{56}$/.test(trimmed)) return trimmed.toLowerCase();
  return addressToPaymentVkh(trimmed);
}

/** Turn wallet, builder and node errors into a sentence that says what to do next. */
export function friendlyError(e: unknown): string {
  if (e instanceof WalletUnavailableError) return e.message;
  const raw =
    e instanceof Error
      ? e.message
      : typeof e === "object" && e !== null && "info" in e
        ? String((e as { info: unknown }).info)
        : String(e);
  if (/declin|reject|cancel|user.*(refus|denied)/i.test(raw)) return "You cancelled the signature in your wallet. Nothing was sent.";
  if (/insufficient|not enough|UTxO Balance/i.test(raw))
    return "Your wallet does not have enough tADA for this amount plus fees. Get test ADA from the Preprod faucet.";
  if (/collateral/i.test(raw)) return "Your wallet needs collateral for smart-contract transactions. Approve the collateral request in Lace and try again.";
  if (/BadInputs|already spent|Unknown transaction input/i.test(raw))
    return "This used funds that were just spent. Wait for the previous transaction to confirm, refresh and try again.";
  if (/already been claimed/i.test(raw)) return "This reward was already claimed. The on-chain bitmap blocks a second claim.";
  if (/min-ADA|minimum.*(ada|lovelace)|invalid quantity 0 of lovelace|BabbageOutputTooSmallUTxO/i.test(raw))
    return "This campaign has no min-ADA reserve left to keep its contract output alive, so this claim cannot be paid. The creator can close it after the deadline.";
  if (/Merkle/i.test(raw)) return "Your Merkle proof does not match this campaign. Reload the distribution and try again.";
  if (/paused/i.test(raw)) return "RewardRail is paused by its governance. Claims and new campaigns resume when it is unpaused; closing always works.";
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}

/** Remembers which wallet the user last connected (its id only, nothing private). */
const LAST_WALLET_KEY = "rewardrail_last_wallet_v1";

type CardanoInjected = Record<string, object | undefined>;

/** Wallet extensions inject `window.cardano` asynchronously; wait briefly for the one we need. */
async function waitForInjectedWallet(walletId: string, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const w = (window as unknown as { cardano?: CardanoInjected }).cardano?.[walletId];
    if (w || Date.now() > deadline) return w;
    await new Promise((r) => setTimeout(r, 150));
  }
}

export function useRewardRail() {
  const provider = useMemo(() => new BlockfrostProvider("/api/blockfrost"), []);

  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [installedWallets, setInstalledWallets] = useState<InstalledWallet[]>([]);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  /** True while a previous session's wallet is being restored on page load. */
  const [restoring, setRestoring] = useState(false);

  const [scripts, setScripts] = useState<RewardRailScripts | null>(null);
  /** Min-ADA reserve a new ADA campaign locks on top of its rewards (returned on close). */
  const [reserveLovelace, setReserveLovelace] = useState<bigint | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignOnChain[] | null>(null);
  const [loadingCampaigns, setLoadingCampaigns] = useState(false);
  const [campaignsError, setCampaignsError] = useState<string | null>(null);
  const [manifests, setManifests] = useState<Record<string, StoredManifest>>({});
  /** Live ContractsLibrary settings (fees, treasury, pause), `null` without settings. */
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  /** Delegation of the campaigns' staking key, read from the chain. */
  const [staking, setStaking] = useState<StakingStatus | null>(null);

  const [tx, setTx] = useState<TxState>({ stage: "idle" });
  const busy = tx.stage === "building" || tx.stage === "signing" || tx.stage === "submitting" || tx.stage === "confirming";

  const readOnly = useMemo(
    () =>
      hasBundledBlueprint()
        ? new RewardRailContract({
            provider,
            network: "preprod",
            wallet: undefined as never,
            deployment: DEPLOYMENT,
          })
        : null,
    [provider],
  );

  useEffect(() => {
    if (!readOnly) return;
    setScripts(readOnly.getScripts());
    setManifests(loadManifests());
    readOnly.estimateReserve().then((r) => setReserveLovelace(BigInt(r)), () => setReserveLovelace(null));
  }, [readOnly]);

  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((data: ProviderStatus) => setStatus(data))
      .catch((e) => setStatus({ connected: false, error: String(e) }));
    try {
      setInstalledWallets(
        BrowserWallet.getInstalledWallets().map((w) => ({ id: w.id, name: w.name, icon: w.icon })),
      );
    } catch {
      setInstalledWallets([]);
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    if (!readOnly) return;
    const stakeKey = DEPLOYMENT?.stakeKeyHash;
    if (stakeKey) {
      const stakeAddress = serializeRewardAddress(stakeKey, false, 0);
      fetch(`/api/blockfrost/accounts/${stakeAddress}`)
        .then(async (r) => {
          if (r.status === 404) return setStaking({ stakeAddress, registered: false, poolId: null, controlled: 0n, rewards: 0n });
          if (!r.ok) return;
          const a = (await r.json()) as { registered?: boolean; active?: boolean; pool_id: string | null; controlled_amount: string; rewards_sum: string };
          setStaking({
            stakeAddress,
            registered: a.registered ?? a.active ?? false,
            poolId: a.pool_id,
            controlled: BigInt(a.controlled_amount ?? "0"),
            rewards: BigInt(a.rewards_sum ?? "0"),
          });
        })
        .catch(() => undefined);
    }
    try {
      setSettings(await readOnly.getSettings());
      setSettingsError(null);
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : "Could not read the protocol settings.");
    }
  }, [readOnly]);

  const refreshCampaigns = useCallback(async () => {
    if (!readOnly) return;
    void refreshSettings();
    setLoadingCampaigns(true);
    setCampaignsError(null);
    try {
      const list = await readOnly.fetchCampaigns();
      list.sort((a, b) => Number(a.datum.deadline - b.datum.deadline));
      setCampaigns(list);
    } catch (e) {
      setCampaignsError(e instanceof Error ? e.message : "Could not load campaigns from Preprod.");
      setCampaigns((prev) => prev ?? []);
    } finally {
      setLoadingCampaigns(false);
    }
  }, [readOnly]);

  useEffect(() => {
    if (status?.connected) void refreshCampaigns();
  }, [status?.connected, refreshCampaigns]);

  const refreshBalance = useCallback(async (w: ConnectedWallet | null) => {
    if (!w) return;
    try {
      const lovelace = await w.api.getLovelace();
      setWallet((cur) => (cur && cur.address === w.address ? { ...cur, lovelace } : cur));
    } catch {
      // balance display only
    }
  }, []);

  const connectWallet = async (
    walletId: string,
    name: string,
    icon: string,
    opts: { silent?: boolean } = {},
  ): Promise<boolean> => {
    if (!opts.silent) {
      setConnecting(walletId);
      setConnectError(null);
    }
    try {
      const api = await ChainBackedWallet.connect(walletId, name, provider);
      const netId = await api.getNetworkId();
      if (netId !== 0) throw new Error(`${name} is on mainnet. Switch it to Preprod in its settings and connect again.`);
      const address = await api.getChangeAddress();
      const lovelace = await api.getLovelace();
      setWallet({ api, name, icon, address, vkh: addressToPaymentVkh(address), lovelace });
      localStorage.setItem(LAST_WALLET_KEY, JSON.stringify({ id: walletId, name, icon }));
      return true;
    } catch (e) {
      if (!opts.silent) setConnectError(friendlyError(e));
      return false;
    } finally {
      if (!opts.silent) setConnecting(null);
    }
  };

  const disconnect = () => {
    localStorage.removeItem(LAST_WALLET_KEY);
    setWallet(null);
  };

  // Restore the last wallet on load. Some wallets (Lace) report `isEnabled() === false`
  // after a reload even for a site they keep authorized, so we call `enable()` directly,
  // as Mesh's `persist` option does: an authorized wallet answers without a popup, and an
  // unauthorized one asks once. A failed or rejected restore forgets the wallet.
  useEffect(() => {
    let saved: { id: string; name: string; icon: string } | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(LAST_WALLET_KEY) ?? "null");
    } catch {
      saved = null;
    }
    if (!saved?.id) return;
    const last = saved;
    let cancelled = false;
    setRestoring(true);
    (async () => {
      try {
        const injected = await waitForInjectedWallet(last.id);
        if (cancelled) return;
        if (!injected) {
          localStorage.removeItem(LAST_WALLET_KEY);
          return;
        }
        const ok = await connectWallet(last.id, last.name, last.icon, { silent: true });
        if (!ok) localStorage.removeItem(LAST_WALLET_KEY);
      } catch {
        // Stay disconnected; the Connect button still works.
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    // Never hold the top bar on a placeholder for long (e.g. a wallet popup left open).
    const giveUp = setTimeout(() => setRestoring(false), 4000);
    return () => {
      cancelled = true;
      clearTimeout(giveUp);
    };
    // Runs once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const contractFor = (w: ConnectedWallet) =>
    new RewardRailContract({ provider, network: "preprod", wallet: w.api, deployment: DEPLOYMENT });

  /** Protocol fee on a new ADA campaign of `rewardLovelace` (plus the reserve it locks). */
  const quoteCreateFee = (rewardLovelace: bigint): FundingFee | null =>
    settings === null ? { lovelace: 0n, token: 0n } : fundingFee(settings.datum.current, true, rewardLovelace + (reserveLovelace ?? 0n));

  /** build → sign → submit → wait for a block → refresh. One code path for every action. */
  const runTx = async (
    action: TxAction,
    amount: bigint | undefined,
    build: (contract: RewardRailContract) => Promise<{ builtTx: BuiltTx; afterSubmit?: () => void }>,
  ): Promise<boolean> => {
    if (!wallet) return false;
    const w = wallet;
    try {
      setTx({ stage: "building", action, amount });
      const { builtTx, afterSubmit } = await build(contractFor(w));
      setTx({ stage: "signing", action, amount });
      await builtTx.sign();
      setTx({ stage: "submitting", action, amount });
      await builtTx.submit();
      afterSubmit?.();
      const txHash = builtTx.txHash;
      setTx({ stage: "confirming", action, amount, txHash, since: Date.now() });
      const ok = await waitForConfirmation(provider, txHash);
      setTx({ stage: ok ? "confirmed" : "unconfirmed", action, amount, txHash });
      await Promise.all([refreshCampaigns(), refreshBalance(w)]);
      return true;
    } catch (e) {
      setTx({ stage: "failed", action, message: friendlyError(e) });
      return false;
    }
  };

  const createCampaign = (p: CreateParams) =>
    runTx("create", p.fundLovelace + (reserveLovelace ?? 0n) + (quoteCreateFee(p.fundLovelace)?.lovelace ?? 0n), async (contract) => {
      const { builtTx, campaignId } = await contract.createCampaign({
        merkleRoot: p.merkleRoot,
        rewardAmount: p.fundLovelace,
        deadline: p.deadlineMs,
        vestingDurationMs: p.vestingDurationMs,
        minAdaLovelace: reserveLovelace ?? undefined,
      });
      return {
        builtTx,
        afterSubmit: () => {
          saveManifest({
            campaignId,
            merkleRoot: p.merkleRoot,
            entries: p.entries.map((e) => ({ index: e.index, claimant: e.claimant, amount: e.amount.toString() })),
          });
          setManifests(loadManifests());
        },
      };
    });

  const claim = (campaign: CampaignOnChain) => {
    const manifest = manifests[campaign.datum.campaignId];
    const mine = manifest?.entries.find((e) => e.claimant === wallet?.vkh);
    return runTx("claim", mine ? BigInt(mine.amount) : undefined, async (contract) => {
      if (!manifest || !mine || !wallet) throw new Error("Load this campaign's distribution first.");
      const entries: RewardEntry[] = manifest.entries.map((e) => ({
        index: e.index,
        claimant: e.claimant,
        amount: BigInt(e.amount),
      }));
      const tree = buildMerkleTree(entries);
      const builtTx = await contract.claimReward({
        campaignUtxo: campaign.utxo,
        index: mine.index,
        amount: BigInt(mine.amount),
        proof: tree.getProof(mine.index),
        claimantAddress: wallet.address,
      });
      return { builtTx };
    });
  };

  const close = (campaign: CampaignOnChain) =>
    runTx("close", campaign.lovelace, async (contract) => ({
      builtTx: await contract.closeCampaign(campaign.utxo),
    }));

  // ---------------------------- Governance ----------------------------

  const isAdmin = !!wallet && !!DEPLOYMENT?.settings && DEPLOYMENT.settings.adminKeyHash === wallet.vkh;

  /** Propose pausing or resuming the protocol (ContractsLibrary settings, step 1). */
  const proposePause = (paused: boolean) =>
    runTx("governance", undefined, async (contract) => {
      if (!settings) throw new Error("This deployment has no protocol settings.");
      const { builtTx } = await contract.proposeSettings({ ...settings.datum.current, paused });
      return { builtTx };
    }).then(async (ok) => {
      await refreshSettings();
      return ok;
    });

  /** Apply the proposed change once its timelock has passed (step 2). */
  const applySettings = () =>
    runTx("governance", undefined, async (contract) => ({ builtTx: await contract.applySettings() })).then(
      async (ok) => {
        await refreshSettings();
        return ok;
      },
    );

  /** One-time setup: deploy this protocol's settings with the connected wallet as admin and treasury. */
  const deploySettings = () =>
    runTx("governance", undefined, async (contract) => {
      const { builtTx, deployment } = await contract.deploySettings({ applyDelayMs: 0n });
      return {
        builtTx,
        afterSubmit: () => {
          const json = JSON.stringify(deployment, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
          localStorage.setItem(NEW_DEPLOYMENT_KEY, json);
          console.info("RewardRail deployment (publish it as PREPROD_DEPLOYMENT):", json);
        },
      };
    });

  /** Verify a pasted distribution against the on-chain root and keep it locally. Returns an error or null. */
  const importManifest = (campaignId: string, expectedRoot: string, raw: string): string | null => {
    try {
      const parsed = JSON.parse(raw) as { index: number; claimant: string; amount?: string | number; amountAda?: number }[];
      if (!Array.isArray(parsed) || parsed.length === 0) return "Paste a JSON list of recipients.";
      const entries: RewardEntry[] = parsed.map((row) => ({
        index: Number(row.index),
        claimant: resolveVkh(row.claimant),
        amount:
          row.amount !== undefined ? BigInt(row.amount) : BigInt(Math.round(Number(row.amountAda) * 1_000_000)),
      }));
      const tree = buildMerkleTree(entries);
      if (tree.root !== expectedRoot.toLowerCase())
        return "This list does not match the campaign's on-chain Merkle root. Check that it is the exact distribution the creator published.";
      saveManifest({
        campaignId,
        merkleRoot: tree.root,
        entries: entries.map((e) => ({ index: e.index, claimant: e.claimant, amount: e.amount.toString() })),
      });
      setManifests(loadManifests());
      return null;
    } catch (e) {
      return e instanceof SyntaxError ? "That is not valid JSON." : friendlyError(e);
    }
  };

  return {
    status,
    installedWallets,
    wallet,
    connecting,
    restoring,
    connectError,
    setConnectError,
    connectWallet,
    disconnect,
    scripts,
    reserveLovelace,
    settings,
    settingsError,
    staking,
    refreshSettings,
    quoteCreateFee,
    deployment: DEPLOYMENT ?? null,
    isAdmin,
    proposePause,
    applySettings,
    deploySettings,
    campaigns,
    loadingCampaigns,
    campaignsError,
    refreshCampaigns,
    snapshot: (unit: string, exclude: string[]) => snapshotHolders(provider, unit, { exclude }),
    manifests,
    importManifest,
    tx,
    busy,
    dismissTx: () => setTx({ stage: "idle" }),
    createCampaign,
    claim,
    close,
  };
}

export type RewardRail = ReturnType<typeof useRewardRail>;
