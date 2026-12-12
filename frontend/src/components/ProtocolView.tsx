"use client";

import { useEffect, useState } from "react";
import { formatBps, type FeeTier } from "rewardrail-off-chain";
import type { RewardRail } from "@/hooks/useRewardRail";
import { formatAda, formatDateTime } from "@/lib/format";
import { Alert, Check, Clock } from "./ui/icons";
import { Button, Chip, cx, explorer, Hash, Skeleton } from "./ui/primitives";

function useNow(interval = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval]);
  return now;
}

const ADA = 1_000_000n;

/** "0 – 10,000 tADA" style range for a bracket. */
function bracketRange(tiers: FeeTier[], i: number): string {
  const from = tiers[i]!.from / ADA;
  const next = tiers[i + 1];
  const fmt = (n: bigint) => n.toLocaleString("en-US");
  return next ? `${fmt(from)} – ${fmt(next.from / ADA)} tADA` : `Above ${fmt(from)} tADA`;
}

/**
 * How the protocol is governed and what it charges: the live
 * ContractsLibrary settings (fee brackets, treasury, pause), the staking key
 * unclaimed ADA delegates to, and the admin's two-step pause control.
 */
export function ProtocolView({ rr, onConnect }: { rr: RewardRail; onConnect: () => void }) {
  const now = useNow();
  const s = rr.settings;
  const current = s?.datum.current;
  const pending = s?.datum.next ?? null;
  const appliableAt = s?.datum.nextApply !== null && s?.datum.nextApply !== undefined ? Number(s.datum.nextApply) + 2_000 : null;
  const waitSecs = appliableAt !== null ? Math.max(0, Math.ceil((appliableAt - now) / 1000)) : 0;

  return (
    <section className="mx-auto w-full max-w-[720px]" aria-labelledby="protocol-title">
      <h1 id="protocol-title" className="text-headline text-ink">
        Protocol
      </h1>
      <p className="mt-1 text-body text-ink-2">
        What RewardRail charges and who can change it. Every value here is read from the chain.
      </p>

      {!rr.deployment?.settings ? (
        <NotDeployed rr={rr} onConnect={onConnect} />
      ) : !s ? (
        <div className="mt-6 space-y-3">
          {rr.settingsError ? (
            <p role="alert" className="rounded-md bg-critical/12 p-3 text-label font-normal text-critical">
              {rr.settingsError}
            </p>
          ) : (
            <>
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-48 w-full" />
            </>
          )}
        </div>
      ) : (
        <div className="mt-6 space-y-3">
          {/* Status and governance */}
          <div className="rounded-lg bg-sunken p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-label text-ink-2">Status</h2>
              {current!.paused ? <Chip tone="critical">Paused</Chip> : <Chip tone="positive">Live</Chip>}
            </div>
            <p className="mt-2 text-body text-ink">
              {current!.paused
                ? "Claims and new funding are stopped. Creators can still close expired campaigns, so no funds are trapped."
                : "Claims and new campaigns are open."}
            </p>
            <p className="mt-2 text-label font-normal text-ink-3">
              Settings live in a ContractsLibrary settings UTxO. Changing them takes two signed steps: propose, then apply
              after the timelock.
            </p>

            {pending && (
              <div className="mt-3 flex items-start gap-2 rounded-md bg-caution/12 p-3 text-label font-normal text-caution">
                <Clock className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  Proposed: {pending.paused ? "pause the protocol" : "resume the protocol"}.{" "}
                  {waitSecs > 0 ? `Can be applied in ${waitSecs} s.` : "Ready to apply."}
                </span>
              </div>
            )}

            {rr.isAdmin && (
              <div className="mt-4 flex flex-wrap gap-2">
                {pending ? (
                  <Button disabled={rr.busy || waitSecs > 0} onClick={() => void rr.applySettings()}>
                    {waitSecs > 0 ? `Apply in ${waitSecs} s` : "Apply change"}
                  </Button>
                ) : current!.paused ? (
                  <Button disabled={rr.busy} onClick={() => void rr.proposePause(false)}>
                    Propose resume
                  </Button>
                ) : (
                  <Button variant="tinted" disabled={rr.busy} onClick={() => void rr.proposePause(true)}>
                    Propose pause
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Pricing */}
          <div className="rounded-lg bg-sunken p-4">
            <h2 className="text-label text-ink-2">Protocol fee</h2>
            <p className="mt-1 text-label font-normal text-ink-3">
              Charged when a campaign is funded or topped up, never on claims. Each bracket&apos;s rate applies only to
              the part of the amount inside it.
            </p>
            <dl className="mt-3 divide-y divide-hairline">
              {current!.feeTiers.map((t, i) => (
                <div key={i} className="flex items-center justify-between gap-3 py-2">
                  <dt className="tabular text-body text-ink-2">{bracketRange(current!.feeTiers, i)}</dt>
                  <dd className="tabular text-body font-medium text-ink">{formatBps(t.bps)}</dd>
                </div>
              ))}
              <div className="flex items-center justify-between gap-3 py-2">
                <dt className="text-body text-ink-2">Native-token campaigns</dt>
                <dd className="tabular text-body font-medium text-ink">{formatBps(current!.tokenFeeBps)} in the token</dd>
              </div>
              <div className="flex items-center justify-between gap-3 py-2">
                <dt className="text-body text-ink-2">Minimum per funding</dt>
                <dd className="tabular text-body font-medium text-ink">{formatAda(current!.minFeeLovelace)}</dd>
              </div>
            </dl>
            <p className="mt-2 text-label font-normal text-ink-3">
              Example: a 50,000 tADA campaign pays 3% on the first 10,000 and 2.25% on the next 40,000, so 1,200 tADA
              (2.4%).
            </p>
          </div>

          {/* Where value goes */}
          <div className="rounded-lg bg-sunken p-4">
            <h2 className="text-label text-ink-2">Treasury</h2>
            <dl className="mt-3 space-y-2 text-label">
              <div className="flex items-center justify-between gap-3">
                <dt className="font-normal text-ink-3">Fee collector</dt>
                <dd>
                  <Hash value={current!.feeCollector} head={8} tail={6} />
                </dd>
              </div>
              {rr.staking && (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <dt className="font-normal text-ink-3">Campaign staking address</dt>
                    <dd>
                      <Hash value={rr.staking.stakeAddress} href={explorer.stake(rr.staking.stakeAddress)} head={12} tail={6} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <dt className="font-normal text-ink-3">Delegation</dt>
                    <dd className="tabular text-ink-2">
                      {rr.staking.poolId ? (
                        <Hash value={rr.staking.poolId} href={explorer.pool(rr.staking.poolId)} head={10} tail={6} />
                      ) : (
                        <span className="text-caution">{rr.staking.registered ? "Registered, no pool yet" : "Not delegated yet"}</span>
                      )}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <dt className="font-normal text-ink-3">Staking rewards earned</dt>
                    <dd className="tabular text-ink-2">{formatAda(rr.staking.rewards)}</dd>
                  </div>
                </>
              )}
            </dl>
            <ul className="mt-3 space-y-1.5 text-label font-normal text-ink-3">
              <li className="flex gap-2">
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-positive" />
                Every fee payment carries its campaign id on-chain, so revenue is auditable per campaign.
              </li>
              {rr.scripts?.stakeKeyHash && (
                <li className="flex gap-2">
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-positive" />
                  ADA waiting in campaigns is delegated with the protocol&apos;s staking key, so it earns staking rewards
                  for the treasury. Delegation never changes who can spend it.
                </li>
              )}
            </ul>
          </div>

          {/* Contracts */}
          {rr.scripts && (
            <div className="rounded-lg bg-sunken p-4">
              <h2 className="text-label text-ink-2">Contracts</h2>
              <dl className="mt-3 space-y-2 text-label">
                <Row label="Campaign policy">
                  <Hash value={rr.scripts.campaignPolicyId} href={explorer.policy(rr.scripts.campaignPolicyId)} head={8} tail={6} />
                </Row>
                <Row label="Settings policy">
                  <Hash value={rr.scripts.settingsPolicyId} href={explorer.policy(rr.scripts.settingsPolicyId)} head={8} tail={6} />
                </Row>
                <Row label="Campaign address">
                  <Hash value={rr.scripts.campaignAddress} href={explorer.address(rr.scripts.campaignAddress)} head={12} tail={6} />
                </Row>
                <Row label="Vesting address">
                  <Hash value={rr.scripts.vestingAddress} href={explorer.address(rr.scripts.vestingAddress)} head={12} tail={6} />
                </Row>
              </dl>
            </div>
          )}

          {appliableAt !== null && (
            <p className="px-1 text-label font-normal text-ink-3">Pending change appliable from {formatDateTime(appliableAt)}.</p>
          )}
        </div>
      )}
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="font-normal text-ink-3">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/** Shown before the settings exist: a one-time setup for the deployer. */
function NotDeployed({ rr, onConnect }: { rr: RewardRail; onConnect: () => void }) {
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    setSaved(localStorage.getItem("rewardrail_new_deployment_v1"));
  }, [rr.tx.stage]);

  return (
    <div className="mt-6 space-y-3">
      <div className={cx("flex items-start gap-2 rounded-md p-3 text-label font-normal", "bg-caution/12 text-caution")}>
        <Alert className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          This build has no protocol settings, so it charges no fee and cannot be paused. Deploying them is a one-time
          setup: the connected wallet becomes the admin and the treasury.
        </span>
      </div>
      {!rr.wallet ? (
        <Button variant="tinted" onClick={onConnect}>
          Connect wallet
        </Button>
      ) : (
        <Button disabled={rr.busy} onClick={() => void rr.deploySettings()}>
          Deploy protocol settings
        </Button>
      )}
      {saved && (
        <pre className="overflow-x-auto rounded-md bg-sunken p-3 font-mono text-[0.75rem] text-ink-2">{saved}</pre>
      )}
    </div>
  );
}
