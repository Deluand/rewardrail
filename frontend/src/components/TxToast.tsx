"use client";

import { useEffect, useState } from "react";
import type { TxAction, TxState } from "@/hooks/useRewardRail";
import { formatAda } from "@/lib/format";
import { Alert, ArrowUpRight, Check, Clock, Close, Spinner } from "./ui/icons";
import { cx, explorer } from "./ui/primitives";

const DONE: Record<TxAction, string> = {
  create: "Campaign funded",
  claim: "Reward claimed",
  close: "Campaign closed",
  governance: "Settings updated",
};

const VERB: Record<TxAction, string> = {
  create: "Funding campaign",
  claim: "Claiming reward",
  close: "Closing campaign",
  governance: "Updating settings",
};

function useElapsed(since?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [since]);
  return since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
}

/**
 * The transaction's whole life in one place: building → wallet → network →
 * block. Phones get it above the tab bar, desktops bottom-right.
 */
export function TxToast({ tx, onDismiss }: { tx: TxState; onDismiss: () => void }) {
  const elapsed = useElapsed(tx.stage === "confirming" ? tx.since : undefined);

  // Success fades on its own; failures stay until read.
  useEffect(() => {
    if (tx.stage !== "confirmed") return;
    const id = setTimeout(onDismiss, 12_000);
    return () => clearTimeout(id);
  }, [tx, onDismiss]);

  if (tx.stage === "idle") return null;

  const amount = "amount" in tx && tx.amount !== undefined ? ` · ${formatAda(tx.amount)}` : "";
  let icon: React.ReactNode;
  let title: string;
  let body: React.ReactNode;
  let tone: "progress" | "positive" | "critical" | "caution" = "progress";

  switch (tx.stage) {
    case "building":
      icon = <Spinner className="h-5 w-5" />;
      title = `${VERB[tx.action]}${amount}`;
      body = tx.action === "claim" ? "Computing your Merkle proof and building the transaction…" : "Building the transaction…";
      break;
    case "signing":
      icon = <Spinner className="h-5 w-5" />;
      title = "Confirm in your wallet";
      body = "Review the transaction in Lace and sign it. If no window opened, click the Lace icon in your browser toolbar.";
      break;
    case "submitting":
      icon = <Spinner className="h-5 w-5" />;
      title = "Sending to Preprod";
      body = "Submitting the signed transaction…";
      break;
    case "confirming":
      icon = <Clock className="h-5 w-5" />;
      title = "Waiting for confirmation";
      body = (
        <>
          Usually 20–60 seconds · <span className="tabular">{elapsed}s</span>
        </>
      );
      break;
    case "confirmed":
      tone = "positive";
      icon = <Check className="h-5 w-5" />;
      title = `${DONE[tx.action]}${amount}`;
      body = "Confirmed in a block on Cardano Preprod.";
      break;
    case "unconfirmed":
      tone = "caution";
      icon = <Alert className="h-5 w-5" />;
      title = "Sent, not confirmed yet";
      body = "The network is slow. Refresh in a minute before your next action.";
      break;
    case "failed":
      tone = "critical";
      icon = <Alert className="h-5 w-5" />;
      title = `${VERB[tx.action]} failed`;
      body = tx.message;
      break;
  }

  const hash = "txHash" in tx ? tx.txHash : undefined;
  const dismissible = tx.stage === "confirmed" || tx.stage === "unconfirmed" || tx.stage === "failed";

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 md:inset-x-auto md:bottom-6 md:right-6 md:w-[380px]"
    >
      <div key={tx.stage} className="flex animate-toast-in gap-3 rounded-lg bg-raised p-4 shadow-overlay">
        <span
          className={cx(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
            tone === "progress" && "bg-action-tint text-action-soft",
            tone === "positive" && "bg-positive/12 text-positive",
            tone === "caution" && "bg-caution/12 text-caution",
            tone === "critical" && "bg-critical/12 text-critical",
          )}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-title text-ink">{title}</p>
          <p className="mt-0.5 text-label font-normal text-ink-2">{body}</p>
          {hash && (
            <a
              href={explorer.tx(hash)}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-label text-action-soft hover:underline"
            >
              View on Cardanoscan <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
        {dismissible && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-3 hover:bg-hover hover:text-ink"
          >
            <Close className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
