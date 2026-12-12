"use client";

import { useEffect, useMemo, useState } from "react";
import { isClaimed, type CampaignOnChain } from "rewardrail-off-chain";
import type { RewardRail, StoredManifest } from "@/hooks/useRewardRail";
import { countClaims, formatAda, formatAdaNumber, formatDateTime, relativeTime } from "@/lib/format";
import { Alert, Check, ChevronDown, Clock, Gift, Refresh } from "./ui/icons";
import { Button, Chip, cx, explorer, Hash, IconButton, Segmented, Skeleton } from "./ui/primitives";

type Filter = "all" | "mine" | "created";

/** Ticks every 30s so relative deadlines stay honest without re-fetching. */
function useNow(interval = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval]);
  return now;
}

type Relation = {
  manifest?: StoredManifest;
  entry?: StoredManifest["entries"][number];
  claimed: boolean;
  isCreator: boolean;
  expired: boolean;
};

function relationOf(c: CampaignOnChain, rr: RewardRail, now: number): Relation {
  const manifest = rr.manifests[c.datum.campaignId];
  const entry = manifest && rr.wallet ? manifest.entries.find((e) => e.claimant === rr.wallet!.vkh) : undefined;
  return {
    manifest,
    entry,
    claimed: entry ? isClaimed(c.datum.claimedBitmap, entry.index) : false,
    isCreator: !!rr.wallet && rr.wallet.vkh === c.datum.creator,
    expired: now > Number(c.datum.deadline),
  };
}

export function CampaignsView({
  rr,
  onCreate,
  onConnect,
}: {
  rr: RewardRail;
  onCreate: () => void;
  onConnect: () => void;
}) {
  const now = useNow();
  const [filter, setFilter] = useState<Filter>("all");

  const rows = useMemo(() => {
    const list = rr.campaigns ?? [];
    return list
      .map((c) => ({ c, rel: relationOf(c, rr, now) }))
      .filter(({ rel }) => {
        if (filter === "mine") return !!rel.entry;
        if (filter === "created") return rel.isCreator;
        return true;
      });
  }, [rr, now, filter]);

  const claimable = (rr.campaigns ?? []).filter((c) => {
    const rel = relationOf(c, rr, now);
    return rel.entry && !rel.claimed;
  }).length;

  return (
    <section className="mx-auto w-full max-w-[720px]" aria-labelledby="campaigns-title">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id="campaigns-title" className="text-headline text-ink">
            Campaigns
          </h1>
          <p className="mt-1 text-body text-ink-2">
            {rr.wallet
              ? claimable > 0
                ? `You have ${claimable} reward${claimable === 1 ? "" : "s"} ready to claim.`
                : "Rewards you are eligible for appear here."
              : "Connect a wallet to see what you can claim."}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Segmented
            label="Filter campaigns"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "All" },
              { value: "mine", label: "For you" },
              { value: "created", label: "Created" },
            ]}
          />
          <IconButton
            label="Refresh from chain"
            onClick={() => void rr.refreshCampaigns()}
            disabled={rr.loadingCampaigns}
          >
            <Refresh className={cx("h-[18px] w-[18px]", rr.loadingCampaigns && "animate-spin")} />
          </IconButton>
        </div>
      </div>

      {rr.campaignsError && (
        <div role="alert" className="mb-3 flex items-start gap-2 rounded-md bg-critical/12 p-3 text-label font-normal text-critical">
          <Alert className="mt-px h-4 w-4 shrink-0" />
          Could not load campaigns from Preprod: {rr.campaignsError}
        </div>
      )}

      {rr.campaigns === null ? (
        <div className="space-y-3">
          {[0, 1].map((i) => (
            <div key={i} className="rounded-lg bg-sunken p-5">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="mt-3 h-9 w-40" />
              <Skeleton className="mt-5 h-4 w-full" />
            </div>
          ))}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState filter={filter} hasAny={(rr.campaigns ?? []).length > 0} onCreate={onCreate} />
      ) : (
        <ul className="space-y-3">
          {rows.map(({ c, rel }) => (
            <li key={c.datum.campaignId}>
              <CampaignCard c={c} rel={rel} rr={rr} now={now} onConnect={onConnect} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function EmptyState({ filter, hasAny, onCreate }: { filter: Filter; hasAny: boolean; onCreate: () => void }) {
  const copy =
    filter === "mine"
      ? { title: "Nothing to claim yet", body: "When a campaign includes your address, it shows up here." }
      : filter === "created"
        ? { title: "You have not created a campaign", body: "Fund one and share its distribution with recipients." }
        : { title: "No live campaigns", body: "Be the first: fund a campaign and let recipients claim with a Merkle proof." };
  return (
    <div className="flex flex-col items-center rounded-lg bg-sunken px-6 py-12 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-action-tint text-action-soft">
        <Gift className="h-6 w-6" />
      </span>
      <h2 className="mt-4 text-title text-ink">{copy.title}</h2>
      <p className="mt-1 max-w-[42ch] text-body text-ink-2">{copy.body}</p>
      {(filter !== "mine" || !hasAny) && (
        <Button className="mt-5" onClick={onCreate}>
          Create a campaign
        </Button>
      )}
    </div>
  );
}

function CampaignCard({
  c,
  rel,
  rr,
  now,
  onConnect,
}: {
  c: CampaignOnChain;
  rel: Relation;
  rr: RewardRail;
  now: number;
  onConnect: () => void;
}) {
  const [details, setDetails] = useState(false);
  const deadline = Number(c.datum.deadline);
  const total = c.remainingReward + c.datum.totalClaimed;
  const claims = countClaims(c.datum.claimedBitmap);
  const vesting = c.datum.vestingDurationMs > 0n;

  return (
    <article className="rounded-lg bg-sunken">
      <div className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-label text-ink-2">Remaining</div>
            <div className="tabular mt-1 text-display text-ink">
              {formatAdaNumber(c.remainingReward)}
              <span className="ml-2 text-title font-medium text-ink-2">tADA</span>
            </div>
          </div>
          <div className="flex flex-col items-end gap-2">
            {rel.expired ? (
              <Chip tone="caution" dot>Ended</Chip>
            ) : (
              <Chip tone="positive" dot>Live</Chip>
            )}
            {rel.isCreator && <Chip>Created by you</Chip>}
          </div>
        </div>

        <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-label">
          <div className="flex items-center gap-1.5 text-ink-2">
            <Clock className="h-4 w-4" />
            <dt className="sr-only">Deadline</dt>
            <dd title={formatDateTime(deadline)}>
              {rel.expired ? "Ended" : "Ends"} {relativeTime(deadline, now)}
            </dd>
          </div>
          <div className="text-ink-2">
            <dt className="sr-only">Claimed</dt>
            <dd className="tabular">
              {formatAdaNumber(c.datum.totalClaimed)} of {formatAda(total)} claimed · {claims}{" "}
              {claims === 1 ? "claim" : "claims"}
            </dd>
          </div>
          <div className="text-ink-2">
            <dt className="sr-only">Payout</dt>
            <dd>{vesting ? `Vests over ${Number(c.datum.vestingDurationMs) / 60_000} min` : "Instant payout"}</dd>
          </div>
        </dl>

        <ActionArea c={c} rel={rel} rr={rr} onConnect={onConnect} />
      </div>

      <button
        type="button"
        onClick={() => setDetails(!details)}
        aria-expanded={details}
        className="flex w-full items-center justify-between border-t border-hairline px-4 py-3 text-label text-ink-2 transition-colors hover:text-ink sm:px-5"
      >
        On-chain details
        <ChevronDown className={cx("h-4 w-4 transition-transform", details && "rotate-180")} />
      </button>
      {details && (
        <dl className="grid gap-x-6 gap-y-3 px-4 pb-5 text-label sm:grid-cols-2 sm:px-5">
          <Detail label="Campaign ID (thread NFT)">
            <Hash value={c.datum.campaignId} href={explorer.tx(c.utxo.input.txHash)} />
          </Detail>
          <Detail label="Merkle root">
            <Hash value={c.datum.merkleRoot} />
          </Detail>
          <Detail label="Claimed bitmap">
            <span className="font-mono text-[0.8125rem] text-ink">
              {c.datum.claimedBitmap ? `0x${c.datum.claimedBitmap}` : "Empty, no claims yet"}
            </span>
          </Detail>
          <Detail label="Deadline">
            <span className="text-ink">{formatDateTime(deadline)}</span>
          </Detail>
          <Detail label="Min-ADA reserve">
            <span className="tabular text-ink">
              {formatAda(c.reserveLovelace)} <span className="text-ink-3">· returned on close</span>
            </span>
          </Detail>
          {rel.manifest && (
            <Detail label="Distribution">
              <span className="inline-flex items-center gap-1 text-ink">
                {rel.manifest.entries.length} recipient{rel.manifest.entries.length === 1 ? "" : "s"}
                <CopyDistribution manifest={rel.manifest} />
              </span>
            </Detail>
          )}
        </dl>
      )}
    </article>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="mb-0.5 text-ink-3">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function CopyDistribution({ manifest }: { manifest: StoredManifest }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(JSON.stringify(manifest.entries, null, 2));
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      className="ml-1 rounded-full px-2 py-0.5 text-action-soft hover:bg-hover"
    >
      {copied ? "Copied" : "Copy JSON"}
    </button>
  );
}

function ActionArea({
  c,
  rel,
  rr,
  onConnect,
}: {
  c: CampaignOnChain;
  rel: Relation;
  rr: RewardRail;
  onConnect: () => void;
}) {
  const [pasting, setPasting] = useState(false);
  const [raw, setRaw] = useState("");
  const [error, setError] = useState<string | null>(null);

  const closeButton =
    rel.isCreator && rel.expired ? (
      <Button size="lg" variant="secondary" disabled={rr.busy} onClick={() => void rr.close(c)}>
        Close and reclaim {formatAda(c.lovelace)}
      </Button>
    ) : null;

  if (!rr.wallet) {
    return (
      <div className="mt-5">
        <Button size="lg" variant="tinted" onClick={onConnect}>
          Connect wallet to check eligibility
        </Button>
      </div>
    );
  }

  if (!rel.manifest) {
    return (
      <div className="mt-5 space-y-3">
        {pasting ? (
          <div className="rounded-md bg-canvas p-3">
            <label htmlFor={`dist-${c.datum.campaignId}`} className="text-label text-ink-2">
              Paste the distribution the campaign creator shared
            </label>
            <textarea
              id={`dist-${c.datum.campaignId}`}
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                setError(null);
              }}
              rows={4}
              spellCheck={false}
              placeholder='[{"index":0,"claimant":"addr_test1…","amountAda":5}]'
              className="mt-2 w-full resize-y rounded-sm bg-sunken p-3 font-mono text-[0.8125rem] text-ink outline-hidden focus:ring-2 focus:ring-action"
            />
            {error && (
              <p role="alert" className="mt-2 text-label font-normal text-critical">
                {error}
              </p>
            )}
            <div className="mt-3 flex gap-2">
              <Button
                size="md"
                disabled={!raw.trim()}
                onClick={() => setError(rr.importManifest(c.datum.campaignId, c.datum.merkleRoot, raw))}
              >
                Verify and load
              </Button>
              <Button size="md" variant="ghost" onClick={() => setPasting(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button size="lg" variant="tinted" onClick={() => setPasting(true)}>
            Load distribution to claim
          </Button>
        )}
        {closeButton}
      </div>
    );
  }

  if (rel.entry && rel.claimed) {
    return (
      <div className="mt-5 space-y-3">
        <div className="flex items-center gap-2 rounded-md bg-positive/12 px-4 py-3 text-label text-positive">
          <Check className="h-4 w-4" />
          You claimed {formatAda(BigInt(rel.entry.amount))}. A second claim is blocked on-chain.
        </div>
        {closeButton}
      </div>
    );
  }

  if (rel.entry) {
    const amount = BigInt(rel.entry.amount);
    const short = c.remainingReward < amount;
    return (
      <div className="mt-5 space-y-3">
        <Button size="lg" disabled={rr.busy || short} onClick={() => void rr.claim(c)}>
          {short ? "Campaign has run out of funds" : `Claim ${formatAda(amount)}`}
        </Button>
        {closeButton}
      </div>
    );
  }

  return (
    <div className="mt-5 space-y-3">
      <p className="rounded-md bg-canvas px-4 py-3 text-label font-normal text-ink-2">
        Your connected wallet is not one of this campaign&apos;s {rel.manifest.entries.length} recipients.
      </p>
      {closeButton}
    </div>
  );
}
