"use client";

import { useMemo, useState } from "react";
import { allocateProRata, type Snapshot } from "rewardrail-off-chain";
import type { RewardRail } from "@/hooks/useRewardRail";
import { formatAda, lovelaceToAdaString, parseAda, shortAddress } from "@/lib/format";
import { Button, cx, Segmented } from "./ui/primitives";

export type SnapshotRow = { address: string; amount: string };

const pct = (part: bigint, whole: bigint) =>
  whole === 0n ? "0%" : `${(Number((part * 10_000n) / whole) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

function snapshotError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/policy ID/i.test(raw)) return raw;
  if (/404|not.?found/i.test(raw)) return "No holders found for this token on Preprod. Check the policy ID and asset name.";
  if (/429|rate/i.test(raw)) return "The chain provider is rate limiting. Wait a few seconds and try again.";
  return "Could not read the token holders from Preprod. Try again.";
}

/**
 * Build a distribution from on-chain data: everyone holding a token (LP tokens,
 * governance tokens, NFTs) gets a share of the reward pool proportional to
 * their balance.
 */
export function SnapshotPanel({ rr, onApply }: { rr: RewardRail; onApply: (rows: SnapshotRow[]) => void }) {
  const [unit, setUnit] = useState("");
  const [pool, setPool] = useState("100");
  const [minAda, setMinAda] = useState("1");
  const [weighting, setWeighting] = useState<"balance" | "equal">("balance");
  const [exclude, setExclude] = useState("");
  const [showExclude, setShowExclude] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);

  const poolLovelace = parseAda(pool);
  const minLovelace = parseAda(minAda);

  const plan = useMemo(() => {
    if (!snap || !poolLovelace || !minLovelace) return null;
    try {
      return allocateProRata(snap.holders, poolLovelace, { minAmount: minLovelace, weighting });
    } catch {
      return null;
    }
  }, [snap, poolLovelace, minLovelace, weighting]);

  const eligibleSupply = snap ? snap.holders.reduce((s, h) => s + h.quantity, 0n) : 0n;

  const take = async () => {
    setLoading(true);
    setError(null);
    setSnap(null);
    try {
      const list = exclude.split(/[\s,]+/).filter(Boolean);
      const result = await rr.snapshot(unit, list);
      if (result.holders.length === 0) {
        setError(
          result.skippedScripts > 0
            ? "Only script addresses hold this token, and scripts cannot sign a claim."
            : "No holders found for this token on Preprod.",
        );
      } else setSnap(result);
    } catch (e) {
      setError(snapshotError(e));
    } finally {
      setLoading(false);
    }
  };

  const apply = () => {
    if (!plan || plan.recipients.length === 0) return;
    onApply(plan.recipients.map((r) => ({ address: r.address, amount: lovelaceToAdaString(r.amount) })));
  };

  return (
    <div className="mt-3 space-y-3">
      <div>
        <label htmlFor="snap-unit" className="text-label font-normal text-ink-3">
          Reward everyone holding a token: LP tokens, governance tokens or NFTs.
        </label>
        <div className="mt-2 flex items-stretch gap-2">
          <input
            id="snap-unit"
            value={unit}
            onChange={(e) => {
              setUnit(e.target.value);
              setSnap(null);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && unit.trim() && !loading) void take();
            }}
            placeholder="Policy ID + asset name (hex)"
            spellCheck={false}
            autoComplete="off"
            className="h-11 min-w-0 flex-1 rounded-sm bg-canvas px-3 font-mono text-[0.8125rem] text-ink outline-hidden focus:ring-2 focus:ring-action"
          />
          <Button size="md" variant="secondary" loading={loading} disabled={!unit.trim() || loading} onClick={() => void take()}>
            Find holders
          </Button>
        </div>
        <button
          type="button"
          onClick={() => setShowExclude((v) => !v)}
          className="mt-2 rounded-full px-2 py-0.5 text-label font-medium text-action-soft hover:bg-hover"
          aria-expanded={showExclude}
        >
          {showExclude ? "Hide exclusions" : "Exclude addresses"}
        </button>
        {showExclude && (
          <textarea
            value={exclude}
            onChange={(e) => {
              setExclude(e.target.value);
              setSnap(null);
            }}
            rows={3}
            placeholder="Treasury, team or burn addresses, one per line"
            spellCheck={false}
            className="mt-2 w-full resize-y rounded-sm bg-canvas p-3 font-mono text-[0.8125rem] text-ink outline-hidden focus:ring-2 focus:ring-action"
          />
        )}
        {error && <p className="mt-2 text-label font-normal text-critical">{error}</p>}
      </div>

      {snap && (
        <div className="space-y-3 rounded-md bg-canvas p-3">
          <p className="text-label font-normal text-ink-2">
            <span className="tabular font-medium text-ink">{snap.holders.length}</span>{" "}
            {snap.holders.length === 1 ? "holder" : "holders"} can claim
            {snap.skippedScripts > 0 && (
              <span className="text-ink-3">
                {" "}· {snap.skippedScripts} script {snap.skippedScripts === 1 ? "address" : "addresses"} skipped (pools, vaults)
              </span>
            )}
            {snap.excluded > 0 && <span className="text-ink-3"> · {snap.excluded} excluded</span>}
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-label font-normal text-ink-3">Split</span>
            <Segmented
              label="How to split the pool"
              value={weighting}
              onChange={setWeighting}
              options={[
                { value: "balance", label: "By balance" },
                { value: "equal", label: "Equally" },
              ]}
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-label font-normal text-ink-3">Reward pool</span>
              <div className="relative mt-1">
                <input
                  value={pool}
                  onChange={(e) => setPool(e.target.value)}
                  inputMode="decimal"
                  className={cx(
                    "tabular h-10 w-full rounded-sm bg-sunken pl-3 pr-12 text-right text-ink outline-hidden focus:ring-2 focus:ring-action",
                    !poolLovelace && "ring-1 ring-critical/60",
                  )}
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-label text-ink-3">tADA</span>
              </div>
            </label>
            <label className="block">
              <span className="text-label font-normal text-ink-3">Minimum per holder</span>
              <div className="relative mt-1">
                <input
                  value={minAda}
                  onChange={(e) => setMinAda(e.target.value)}
                  inputMode="decimal"
                  className={cx(
                    "tabular h-10 w-full rounded-sm bg-sunken pl-3 pr-12 text-right text-ink outline-hidden focus:ring-2 focus:ring-action",
                    !minLovelace && "ring-1 ring-critical/60",
                  )}
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-label text-ink-3">tADA</span>
              </div>
            </label>
          </div>

          {plan && plan.recipients.length > 0 ? (
            <>
              <ul className="space-y-1.5" aria-label="Largest recipients">
                {plan.recipients.slice(0, 5).map((r) => (
                  <li key={r.vkh} className="flex items-center justify-between gap-3 text-label font-normal">
                    <span className="truncate font-mono text-ink-2">{shortAddress(r.address)}</span>
                    <span className="tabular shrink-0 text-ink-3">
                      {weighting === "balance" ? pct(r.quantity, eligibleSupply) : `holds ${r.quantity.toLocaleString("en-US")}`}
                    </span>
                    <span className="tabular w-24 shrink-0 text-right text-ink">{formatAda(r.amount)}</span>
                  </li>
                ))}
              </ul>
              {(plan.recipients.length > 5 || plan.dropped > 0) && (
                <p className="text-label font-normal text-ink-3">
                  {plan.recipients.length > 5 && <>+{plan.recipients.length - 5} more. </>}
                  {plan.dropped > 0 && (
                    <>
                      {plan.dropped} {plan.dropped === 1 ? "holder" : "holders"} below the minimum left out; their share goes to
                      the rest.
                    </>
                  )}
                </p>
              )}
              <Button size="md" variant="tinted" className="w-full" onClick={apply}>
                Use {plan.recipients.length} {plan.recipients.length === 1 ? "recipient" : "recipients"} · {formatAda(plan.allocated)}
              </Button>
            </>
          ) : (
            <p className="text-label font-normal text-caution">
              {poolLovelace && minLovelace
                ? "The pool is too small to give any holder the minimum. Raise the pool or lower the minimum."
                : "Enter a reward pool and a minimum above 0."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
