"use client";

import type { RewardRail } from "@/hooks/useRewardRail";
import { formatAdaNumber, shortAddress } from "@/lib/format";
import { ArrowUpRight, ChevronDown, Copy, Layers, Logout, LogoMark, PlusCircle, Shield, Wallet } from "./ui/icons";
import { Button, cx, explorer, Sheet, Skeleton, useCopy, usePopover } from "./ui/primitives";

export type View = "campaigns" | "create" | "protocol";

export const NAV: { value: View; label: string }[] = [
  { value: "campaigns", label: "Campaigns" },
  { value: "create", label: "Create" },
  { value: "protocol", label: "Protocol" },
];

export function TopBar({
  rr,
  view,
  onView,
  onOpenWallets,
}: {
  rr: RewardRail;
  view: View;
  onView: (v: View) => void;
  onOpenWallets: () => void;
}) {
  return (
    <header className="sticky top-0 z-30 bg-canvas/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-[1200px] items-center gap-2 px-4 sm:px-6">
        <button
          type="button"
          onClick={() => onView("campaigns")}
          className="mr-2 flex items-center gap-2.5 rounded-md"
          aria-label="RewardRail home"
        >
          <LogoMark className="h-8 w-8" />
          <span className="hidden text-title tracking-[-0.01em] text-ink sm:inline">RewardRail</span>
        </button>

        <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
          {NAV.map((n) => (
            <button
              key={n.value}
              type="button"
              onClick={() => onView(n.value)}
              aria-current={view === n.value ? "page" : undefined}
              className={cx(
                "h-9 rounded-full px-3.5 text-[0.9375rem] font-medium transition-colors",
                view === n.value ? "text-ink" : "text-ink-2 hover:text-ink",
              )}
            >
              {n.label}
            </button>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <NetworkChip rr={rr} />
          {rr.wallet ? <AccountMenu rr={rr} /> : rr.restoring ? (
            <Skeleton className="h-10 w-32 rounded-full" />
          ) : (
            <Button size="md" onClick={onOpenWallets} icon={<Wallet className="h-4 w-4" />}>
              Connect
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}

function NetworkChip({ rr }: { rr: RewardRail }) {
  const s = rr.status;
  const ok = s?.connected;
  const title = ok
    ? `Connected to Cardano ${s?.network} via ${s?.provider} · block ${s?.height?.toLocaleString()}`
    : s
      ? `Chain provider unavailable: ${s.error ?? "unknown error"}`
      : "Checking connection…";
  return (
    <span
      title={title}
      className="hidden h-9 items-center gap-2 rounded-full px-3 text-label text-ink-2 sm:inline-flex"
    >
      <span
        className={cx("h-2 w-2 rounded-full", ok ? "bg-positive" : s ? "bg-critical" : "bg-ink-3")}
        aria-hidden="true"
      />
      {ok ? "Preprod" : s ? "Offline" : "Preprod"}
    </span>
  );
}

function AccountMenu({ rr }: { rr: RewardRail }) {
  const w = rr.wallet!;
  const { open, setOpen, ref } = usePopover();
  const { copied, copy } = useCopy();
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex h-10 items-center gap-2 rounded-full bg-raised pl-1.5 pr-3 transition-colors hover:bg-hover"
      >
        {w.icon ? (
          <img src={w.icon} alt="" className="h-7 w-7 rounded-full bg-sunken p-1" />
        ) : (
          <span className="h-7 w-7 rounded-full bg-brand" />
        )}
        <span className="tabular hidden text-label text-ink sm:inline">{formatAdaNumber(w.lovelace)} tADA</span>
        <span className="font-mono text-[0.8125rem] text-ink sm:hidden">{shortAddress(w.address).slice(0, 10)}</span>
        <ChevronDown className={cx("h-4 w-4 text-ink-2 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-12 w-[300px] animate-sheet-in rounded-lg bg-raised p-2 shadow-overlay"
        >
          <div className="px-3 pb-3 pt-2">
            <div className="text-label text-ink-2">{w.name} · Preprod</div>
            <div className="tabular mt-1 text-headline text-ink">{formatAdaNumber(w.lovelace)} tADA</div>
            <div className="mt-1 truncate font-mono text-[0.8125rem] text-ink-2" title={w.address}>
              {shortAddress(w.address)}
            </div>
          </div>
          <div className="h-px bg-hairline" />
          <MenuItem onClick={() => void copy(w.address)} icon={<Copy className="h-4 w-4" />}>
            {copied ? "Address copied" : "Copy address"}
          </MenuItem>
          <MenuItem as="a" href={explorer.address(w.address)} icon={<ArrowUpRight className="h-4 w-4" />}>
            View on Cardanoscan
          </MenuItem>
          <MenuItem
            onClick={() => {
              setOpen(false);
              rr.disconnect();
            }}
            icon={<Logout className="h-4 w-4" />}
          >
            Disconnect
          </MenuItem>
        </div>
      )}
    </div>
  );
}

function MenuItem({
  children,
  icon,
  onClick,
  as,
  href,
}: {
  children: React.ReactNode;
  icon: React.ReactNode;
  onClick?: () => void;
  as?: "a";
  href?: string;
}) {
  const cls =
    "flex h-11 w-full items-center gap-3 rounded-md px-3 text-left text-[0.9375rem] text-ink transition-colors hover:bg-hover";
  const inner = (
    <>
      <span className="text-ink-2">{icon}</span>
      {children}
    </>
  );
  return as === "a" ? (
    <a role="menuitem" href={href} target="_blank" rel="noreferrer" className={cls}>
      {inner}
    </a>
  ) : (
    <button role="menuitem" type="button" onClick={onClick} className={cls}>
      {inner}
    </button>
  );
}

export function WalletSheet({ rr, open, onClose }: { rr: RewardRail; open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Connect a wallet">
      {rr.installedWallets.length === 0 ? (
        <div className="rounded-md bg-sunken p-4">
          <p className="text-body text-ink">No Cardano wallet found in this browser.</p>
          <p className="mt-1 text-label font-normal text-ink-2">
            Install Lace, switch it to Preprod and reload this page.
          </p>
          <a
            href="https://www.lace.io"
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1 text-label text-action-soft hover:underline"
          >
            Get Lace <ArrowUpRight className="h-3.5 w-3.5" />
          </a>
        </div>
      ) : (
        <ul className="space-y-1">
          {rr.installedWallets.map((w) => (
            <li key={w.id}>
              <button
                type="button"
                disabled={rr.connecting !== null}
                onClick={async () => {
                  if (await rr.connectWallet(w.id, w.name, w.icon)) onClose();
                }}
                className="flex h-14 w-full items-center gap-3 rounded-md bg-sunken px-3 text-left transition-colors hover:bg-hover disabled:opacity-60"
              >
                {w.icon ? <img src={w.icon} alt="" className="h-8 w-8 rounded-sm" /> : <Wallet className="h-6 w-6" />}
                <span className="flex-1 text-[0.9375rem] font-medium capitalize text-ink">{w.name}</span>
                {rr.connecting === w.id && <span className="text-label text-ink-2">Approve in wallet…</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {rr.connectError && (
        <p role="alert" className="mt-3 rounded-md bg-critical/12 p-3 text-label font-normal text-critical">
          {rr.connectError}
        </p>
      )}
      <p className="mt-4 text-label font-normal text-ink-3">
        RewardRail runs on Cardano Preprod. Your wallet only signs; balances are read from the chain.
      </p>
    </Sheet>
  );
}

/** Phone navigation: a bottom tab bar, thumb-reachable. */
export function BottomNav({ view, onView }: { view: View; onView: (v: View) => void }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-hairline bg-canvas/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
    >
      <div className="mx-auto grid h-16 max-w-md grid-cols-3">
        {NAV.map((n) => (
          <button
            key={n.value}
            type="button"
            onClick={() => onView(n.value)}
            aria-current={view === n.value ? "page" : undefined}
            className={cx(
              "flex flex-col items-center justify-center gap-1 text-[0.75rem] font-medium",
              view === n.value ? "text-ink" : "text-ink-3",
            )}
          >
            <span
              className={cx(
                "flex h-7 w-12 items-center justify-center rounded-full transition-colors",
                view === n.value && "bg-hover",
              )}
            >
              {n.value === "campaigns" ? <LayersIcon /> : n.value === "create" ? <PlusIcon /> : <ShieldIcon />}
            </span>
            {n.label}
          </button>
        ))}
      </div>
    </nav>
  );
}

const LayersIcon = () => <Layers className="h-5 w-5" />;
const PlusIcon = () => <PlusCircle className="h-5 w-5" />;
const ShieldIcon = () => <Shield className="h-5 w-5" />;
