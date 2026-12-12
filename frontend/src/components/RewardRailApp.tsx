"use client";

import { useCallback, useState } from "react";
import { useRewardRail } from "@/hooks/useRewardRail";
import { CampaignsView } from "./CampaignsView";
import { CreateView } from "./CreateView";
import { ProtocolView } from "./ProtocolView";
import { BottomNav, TopBar, WalletSheet, type View } from "./TopBar";
import { TxToast } from "./TxToast";
import { explorer, Hash } from "./ui/primitives";

export default function RewardRailApp() {
  const rr = useRewardRail();
  const [view, setView] = useState<View>("campaigns");
  const [walletsOpen, setWalletsOpen] = useState(false);
  const { setConnectError } = rr;
  const openWallets = useCallback(() => {
    setConnectError(null);
    setWalletsOpen(true);
  }, [setConnectError]);
  const closeWallets = useCallback(() => setWalletsOpen(false), []);

  const go = (v: View) => {
    setView(v);
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="flex min-h-screen flex-col">
      <TopBar rr={rr} view={view} onView={go} onOpenWallets={openWallets} />

      <main className="flex-1 px-4 pb-28 pt-6 sm:px-6 sm:pt-10 md:pb-16">
        {rr.status && !rr.status.connected && (
          <div role="alert" className="mx-auto mb-6 max-w-[720px] rounded-md bg-critical/12 p-3 text-label font-normal text-critical">
            Cannot reach Cardano Preprod: {rr.status.error ?? "provider unavailable"}. Check DEMETER_API_KEY in .env.local.
          </div>
        )}
        {!rr.scripts && (
          <div role="alert" className="mx-auto mb-6 max-w-[720px] rounded-md bg-caution/12 p-3 text-label font-normal text-caution">
            Contracts are not bundled. Run <code className="font-mono">just build</code> and restart the app.
          </div>
        )}

        {view === "campaigns" ? (
          <CampaignsView rr={rr} onCreate={() => go("create")} onConnect={openWallets} />
        ) : view === "create" ? (
          <CreateView rr={rr} onConnect={openWallets} onCreated={() => go("campaigns")} />
        ) : (
          <ProtocolView rr={rr} onConnect={openWallets} />
        )}
      </main>

      {rr.scripts && (
        <footer className="mb-16 border-t border-hairline px-4 py-6 sm:px-6 md:mb-0">
          <div className="mx-auto flex max-w-[1200px] flex-col gap-3 text-label font-normal text-ink-3 md:flex-row md:items-center md:justify-between">
            <span>RewardRail · Plutus V3 on Cardano Preprod</span>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                Campaign policy
                <Hash value={rr.scripts.campaignPolicyId} href={explorer.policy(rr.scripts.campaignPolicyId)} head={6} tail={4} />
              </span>
              <span className="inline-flex items-center gap-1.5">
                Vesting
                <Hash value={rr.scripts.vestingAddress} href={explorer.address(rr.scripts.vestingAddress)} head={10} tail={4} />
              </span>
            </div>
          </div>
        </footer>
      )}

      <BottomNav view={view} onView={go} />
      <WalletSheet rr={rr} open={walletsOpen} onClose={closeWallets} />
      <TxToast tx={rr.tx} onDismiss={rr.dismissTx} />
    </div>
  );
}
