"use client";

import { useMemo, useState } from "react";
import { buildMerkleTree, formatBps, MAX_CLAIM_INDEX, type ProtocolSettings, type RewardEntry } from "rewardrail-off-chain";
import { resolveVkh, type RewardRail } from "@/hooks/useRewardRail";
import { formatAda, formatDateTime, parseAda } from "@/lib/format";
import { Alert, Plus, Trash } from "./ui/icons";
import { Button, cx, Hash, IconButton, Segmented } from "./ui/primitives";
import { SnapshotPanel } from "./SnapshotPanel";

type Row = { id: number; address: string; amount: string };
type DeadlinePreset = "1" | "24" | "168" | "custom";
type Payout = "instant" | "vesting";
type Source = "manual" | "holders";

/** Rows rendered before the list collapses behind "Show all". */
const VISIBLE_ROWS = 8;

let nextId = 1;
const newRow = (address = "", amount = "5"): Row => ({ id: nextId++, address, amount });

export function CreateView({ rr, onConnect, onCreated }: { rr: RewardRail; onConnect: () => void; onCreated: () => void }) {
  const [rows, setRows] = useState<Row[]>(() => [newRow(rr.wallet?.address ?? "")]);
  const [source, setSource] = useState<Source>("manual");
  const [showAllRows, setShowAllRows] = useState(false);
  const [fund, setFund] = useState("10");
  const [fundTouched, setFundTouched] = useState(false);
  const [deadline, setDeadline] = useState<DeadlinePreset>("24");
  const [customHours, setCustomHours] = useState("48");
  const [payout, setPayout] = useState<Payout>("instant");
  const [vestingMinutes, setVestingMinutes] = useState("60");

  // Per-row validation, so errors sit next to the field that caused them.
  const checked = useMemo(
    () =>
      rows.map((r, index) => {
        let addressError: string | null = null;
        let vkh: string | null = null;
        if (r.address.trim()) {
          try {
            vkh = resolveVkh(r.address);
          } catch {
            addressError = "Not a valid Preprod address or payment key hash";
          }
        }
        const lovelace = parseAda(r.amount);
        return { ...r, index, vkh, lovelace, addressError, amountError: r.amount.trim() && !lovelace ? "Enter an amount above 0" : null };
      }),
    [rows],
  );

  const duplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const c of checked) {
      if (!c.vkh) continue;
      if (seen.has(c.vkh)) return true;
      seen.add(c.vkh);
    }
    return false;
  }, [checked]);

  const complete = checked.every((c) => c.vkh && c.lovelace);
  const entries: RewardEntry[] = complete
    ? checked.map((c) => ({ index: c.index, claimant: c.vkh!, amount: c.lovelace! }))
    : [];
  const total = checked.reduce((s, c) => s + (c.lovelace ?? 0n), 0n);
  const tree = useMemo(() => (entries.length > 0 ? buildMerkleTree(entries) : null), [JSON.stringify(entries, (_, v) => (typeof v === "bigint" ? v.toString() : v))]); // eslint-disable-line react-hooks/exhaustive-deps

  const fundLovelace = fundTouched ? parseAda(fund) : total > 0n ? total : parseAda(fund);
  const shownFund = fundTouched ? fund : total > 0n ? (Number(total) / 1_000_000).toString() : fund;
  const reserve = rr.reserveLovelace ?? null;
  const fee = fundLovelace !== null && reserve !== null ? rr.quoteCreateFee(fundLovelace) : null;
  const locked = fundLovelace !== null && reserve !== null ? fundLovelace + BigInt(reserve) : null;
  const spend = locked !== null && fee !== null ? locked + fee.lovelace : null;
  const paused = rr.settings?.datum.current.paused === true;

  const hours = deadline === "custom" ? Number(customHours) : Number(deadline);
  const hoursValid = Number.isFinite(hours) && hours > 0;
  const deadlineMs = hoursValid ? Date.now() + hours * 3_600_000 : null;
  const vestMinutes = Number(vestingMinutes);
  const vestingValid = payout === "instant" || (Number.isFinite(vestMinutes) && vestMinutes > 0);

  // The single reason the primary action can't run yet, in the user's words.
  const blocker = !rr.wallet
    ? null
    : rows.some((r) => !r.address.trim())
      ? "Add an address for every recipient"
      : checked.some((c) => c.addressError)
        ? "Fix the invalid address"
        : checked.some((c) => !c.lovelace)
          ? "Enter an amount for every recipient"
          : duplicate
            ? "Each address can appear only once"
            : !fundLovelace
              ? "Enter how much to fund"
              : fundLovelace < total
                ? "Funding is below the total promised"
                : !hoursValid
                  ? "Choose a deadline"
                  : !vestingValid
                    ? "Set a vesting duration"
                    : reserve === null
                      ? "Reading network parameters…"
                      : paused
                        ? "Paused by protocol governance"
                        : spend! > rr.wallet.lovelace
                        ? "Not enough tADA in your wallet"
                        : null;

  const update = (id: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const myAddressListed = !!rr.wallet && rows.some((r) => r.address.trim() === rr.wallet!.address);

  const submit = async () => {
    if (!tree || !fundLovelace || !deadlineMs || blocker) return;
    const ok = await rr.createCampaign({
      entries,
      merkleRoot: tree.root,
      fundLovelace,
      deadlineMs: BigInt(Math.round(deadlineMs)),
      vestingDurationMs: payout === "vesting" ? BigInt(Math.round(vestMinutes * 60_000)) : 0n,
    });
    if (ok) onCreated();
  };

  return (
    <section className="mx-auto w-full max-w-[480px]" aria-labelledby="create-title">
      <h1 id="create-title" className="text-headline text-ink">
        Create a campaign
      </h1>
      <p className="mt-1 text-body text-ink-2">
        Lock tADA in the contract. Each recipient claims their share with a Merkle proof, once.
      </p>

      <div className="mt-6 space-y-1">
        {/* Recipients */}
        <div className="rounded-lg bg-sunken p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-label text-ink-2">
              Recipients
              <span className="tabular ml-2 font-normal text-ink-3">{rows.length}</span>
            </h2>
            <Segmented
              label="Recipient source"
              value={source}
              onChange={setSource}
              options={[
                { value: "manual", label: "List" },
                { value: "holders", label: "Token holders" },
              ]}
            />
          </div>
          {source === "holders" && (
            <SnapshotPanel
              rr={rr}
              onApply={(list) => {
                setRows(list.map((r) => newRow(r.address, r.amount)));
                setFundTouched(false);
                setShowAllRows(false);
                setSource("manual");
              }}
            />
          )}
          {source === "manual" && (
          <>
          <ul className="mt-3 space-y-3">
            {(showAllRows ? checked : checked.slice(0, VISIBLE_ROWS)).map((r, i) => (
              <li key={r.id}>
                <div className="flex items-stretch gap-2">
                  <div className="min-w-0 flex-1">
                    <label htmlFor={`addr-${r.id}`} className="sr-only">
                      Recipient {i + 1} address
                    </label>
                    <input
                      id={`addr-${r.id}`}
                      value={r.address}
                      onChange={(e) => update(r.id, { address: e.target.value })}
                      placeholder="addr_test1…"
                      spellCheck={false}
                      autoComplete="off"
                      aria-invalid={!!r.addressError}
                      className={cx(
                        "h-11 w-full rounded-sm bg-canvas px-3 font-mono text-[0.8125rem] text-ink outline-hidden transition-shadow focus:ring-2 focus:ring-action",
                        r.addressError && "ring-1 ring-critical/60",
                      )}
                    />
                  </div>
                  <div className="relative w-[112px] shrink-0">
                    <label htmlFor={`amt-${r.id}`} className="sr-only">
                      Recipient {i + 1} amount in tADA
                    </label>
                    <input
                      id={`amt-${r.id}`}
                      value={r.amount}
                      onChange={(e) => update(r.id, { amount: e.target.value })}
                      inputMode="decimal"
                      placeholder="0"
                      aria-invalid={!!r.amountError}
                      className={cx(
                        "tabular h-11 w-full rounded-sm bg-canvas pl-3 pr-12 text-right text-[0.9375rem] text-ink outline-hidden focus:ring-2 focus:ring-action",
                        r.amountError && "ring-1 ring-critical/60",
                      )}
                    />
                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-label text-ink-3">
                      tADA
                    </span>
                  </div>
                  {rows.length > 1 && (
                    <IconButton
                      label={`Remove recipient ${i + 1}`}
                      onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}
                      className="h-11 w-9 rounded-sm"
                    >
                      <Trash className="h-4 w-4" />
                    </IconButton>
                  )}
                </div>
                {(r.addressError || r.amountError) && (
                  <p className="mt-1.5 text-label font-normal text-critical">{r.addressError ?? r.amountError}</p>
                )}
              </li>
            ))}
          </ul>
          {!showAllRows && checked.length > VISIBLE_ROWS && (
            <button
              type="button"
              onClick={() => setShowAllRows(true)}
              className="mt-3 rounded-full px-2 py-0.5 text-label font-medium text-action-soft hover:bg-hover"
            >
              Show all {checked.length} recipients
              {checked.slice(VISIBLE_ROWS).some((c) => c.addressError || c.amountError) && (
                <span className="ml-1 text-critical">· some need fixing</span>
              )}
            </button>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon={<Plus className="h-4 w-4" />}
              disabled={rows.length > MAX_CLAIM_INDEX}
              onClick={() => setRows((rs) => [...rs, newRow()])}
            >
              Add recipient
            </Button>
            {rr.wallet && !myAddressListed && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setRows((rs) =>
                    rs.length === 1 && !rs[0]!.address.trim()
                      ? [{ ...rs[0]!, address: rr.wallet!.address }]
                      : [...rs, newRow(rr.wallet!.address)],
                  )
                }
              >
                Add my address
              </Button>
            )}
          </div>
          {duplicate && (
            <p className="mt-2 text-label font-normal text-caution">The same address appears more than once.</p>
          )}
          </>
          )}
        </div>

        {/* Funding */}
        <div className="rounded-lg bg-sunken p-4">
          <label htmlFor="fund" className="text-label text-ink-2">
            You fund
          </label>
          <div className="mt-1 flex items-center gap-3">
            <input
              id="fund"
              value={shownFund}
              onChange={(e) => {
                setFundTouched(true);
                setFund(e.target.value);
              }}
              inputMode="decimal"
              placeholder="0"
              className="tabular min-w-0 flex-1 bg-transparent text-display text-ink outline-hidden"
            />
            <span className="rounded-full bg-raised px-3 py-1.5 text-label text-ink">tADA</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-label font-normal">
            <span className={cx("tabular", fundLovelace !== null && fundLovelace < total ? "text-caution" : "text-ink-3")}>
              Total promised {formatAda(total)}
            </span>
            {rr.wallet && (
              <span className="tabular text-ink-3">
                Balance {formatAda(rr.wallet.lovelace)}
                {total > 0n && fundLovelace !== total && (
                  <button
                    type="button"
                    onClick={() => {
                      setFundTouched(true);
                      setFund((Number(total) / 1_000_000).toString());
                    }}
                    className="ml-2 rounded-full px-2 py-0.5 font-medium text-action-soft hover:bg-hover"
                  >
                    Match total
                  </button>
                )}
              </span>
            )}
          </div>
        </div>

        {/* What actually gets locked */}
        <div className="rounded-lg bg-sunken px-4 py-3 text-label font-normal">
          <dl className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-3">Rewards</dt>
              <dd className="tabular text-ink-2">{fundLovelace ? formatAda(fundLovelace) : "—"}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-3">
                Min-ADA reserve
                <span className="ml-1.5 text-ink-3/80">· returned when you close</span>
              </dt>
              <dd className="tabular text-ink-2">{reserve !== null ? formatAda(reserve) : "…"}</dd>
            </div>
            {rr.settings && (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-3">
                  Protocol fee
                  <span className="ml-1.5 text-ink-3/80">· {feeLabel(rr.settings.datum.current, locked)}</span>
                </dt>
                <dd className="tabular text-ink-2">{fee !== null ? formatAda(fee.lovelace) : "…"}</dd>
              </div>
            )}
            <div className="flex items-center justify-between gap-3 border-t border-hairline pt-1.5">
              <dt className="font-medium text-ink-2">{rr.settings ? "You send" : "Total locked"}</dt>
              <dd className="tabular font-medium text-ink">{spend !== null ? formatAda(spend) : "—"}</dd>
            </div>
          </dl>
          <p className="mt-2 text-ink-3">
            Cardano requires every contract output to hold a minimum of ADA. The reserve keeps the campaign alive until
            the last claim, so every recipient can be paid in full.
          </p>
        </div>

        {/* Terms */}
        <div className="rounded-lg bg-sunken p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-label text-ink-2">Claim window</h2>
            <Segmented
              label="Claim window"
              value={deadline}
              onChange={setDeadline}
              options={[
                { value: "1", label: "1 h" },
                { value: "24", label: "1 day" },
                { value: "168", label: "7 days" },
                { value: "custom", label: "Custom" },
              ]}
            />
          </div>
          {deadline === "custom" && (
            <div className="mt-3 flex items-center gap-2">
              <label htmlFor="hours" className="sr-only">
                Hours from now
              </label>
              <input
                id="hours"
                value={customHours}
                onChange={(e) => setCustomHours(e.target.value)}
                inputMode="decimal"
                className="tabular h-10 w-24 rounded-sm bg-canvas px-3 text-right text-ink outline-hidden focus:ring-2 focus:ring-action"
              />
              <span className="text-label font-normal text-ink-2">hours from now</span>
            </div>
          )}
          <p className="mt-2 text-label font-normal text-ink-3">
            {deadlineMs ? <>Ends {formatDateTime(deadlineMs)} · </> : null}You can reclaim what is left only after it ends.
          </p>

          <div className="my-4 h-px bg-hairline" />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-label text-ink-2">Payout</h2>
            <Segmented
              label="Payout"
              value={payout}
              onChange={setPayout}
              options={[
                { value: "instant", label: "Instant" },
                { value: "vesting", label: "Linear vesting" },
              ]}
            />
          </div>
          {payout === "vesting" && (
            <div className="mt-3 flex items-center gap-2">
              <label htmlFor="vest" className="sr-only">
                Vesting duration in minutes
              </label>
              <input
                id="vest"
                value={vestingMinutes}
                onChange={(e) => setVestingMinutes(e.target.value)}
                inputMode="numeric"
                className="tabular h-10 w-24 rounded-sm bg-canvas px-3 text-right text-ink outline-hidden focus:ring-2 focus:ring-action"
              />
              <span className="text-label font-normal text-ink-2">minutes to unlock fully</span>
            </div>
          )}
          <p className="mt-2 text-label font-normal text-ink-3">
            {payout === "instant"
              ? "Recipients receive their tADA as soon as they claim."
              : "Claims lock in the vesting contract and unlock linearly over this time."}
          </p>
        </div>
      </div>

      {tree && (
        <div className="mt-3 flex items-center justify-between gap-3 px-1 text-label">
          <span className="text-ink-3">Merkle root</span>
          <Hash value={tree.root} head={8} tail={8} />
        </div>
      )}

      <div className="mt-4">
        {!rr.wallet ? (
          <Button size="lg" variant="tinted" onClick={onConnect}>
            Connect wallet
          </Button>
        ) : blocker ? (
          <Button size="lg" variant="tinted" disabled>
            {blocker}
          </Button>
        ) : (
          <Button size="lg" disabled={rr.busy} onClick={() => void submit()}>
            Lock {formatAda(spend!)} in campaign
          </Button>
        )}
        {rr.wallet && !blocker && fundLovelace! > total && total > 0n && (
          <p className="mt-2 flex items-center gap-1.5 px-1 text-label font-normal text-ink-3">
            <Alert className="h-3.5 w-3.5" />
            {formatAda(fundLovelace! - total)} is not promised to anyone and comes back to you after the deadline.
          </p>
        )}
      </div>
    </section>
  );
}

/** "3% · min 5 tADA" style summary of the bracket a campaign falls in. */
function feeLabel(settings: ProtocolSettings, locked: bigint | null): string {
  const tiers = settings.feeTiers;
  const amount = locked ?? 0n;
  let bracket = tiers[0]!;
  for (const t of tiers) if (amount > t.from) bracket = t;
  return `${formatBps(bracket.bps)} · min ${formatAda(settings.minFeeLovelace)}`;
}
