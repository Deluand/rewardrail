import { describe, expect, it } from "vitest";

import {
  decodeSettingsDatum,
  defaultProtocolSettings,
  encodeSettingsDatum,
  formatBps,
  fundingFee,
  tieredFee,
  validateProtocolSettings,
} from "./fees.js";
import { serializeData } from "@meshsdk/core";

const ADA = 1_000_000n;
const collector = "44".repeat(28);
const settings = defaultProtocolSettings(collector);

describe("protocol fee", () => {
  // Same cases as the Aiken tests in on-chain/validators/campaign.ak.
  it("applies Merkl-style brackets marginally", () => {
    expect(tieredFee(settings.feeTiers, 1_000n * ADA)).toBe(30n * ADA);
    expect(tieredFee(settings.feeTiers, 50_000n * ADA)).toBe(1_200n * ADA);
    expect(tieredFee(settings.feeTiers, 2_000_000n * ADA)).toBe(33_075n * ADA);
    expect(tieredFee(settings.feeTiers, 0n)).toBe(0n);
    // Exactly on a bracket edge: 10,000 ADA at 3%.
    expect(tieredFee(settings.feeTiers, 10_000n * ADA)).toBe(300n * ADA);
  });

  it("charges the minimum on small ADA fundings and a token rate plus minimum on tokens", () => {
    expect(fundingFee(settings, true, 100n * ADA)).toEqual({ lovelace: 5n * ADA, token: 0n });
    expect(fundingFee(settings, true, 1_000n * ADA)).toEqual({ lovelace: 30n * ADA, token: 0n });
    expect(fundingFee(settings, false, 1_000_000n)).toEqual({ lovelace: 5n * ADA, token: 30_000n });
    expect(fundingFee(settings, true, 0n)).toEqual({ lovelace: 0n, token: 0n });
  });

  it("validates settings like the on-chain callback", () => {
    expect(validateProtocolSettings(settings)).toBeNull();
    expect(
      validateProtocolSettings({ ...settings, feeTiers: [{ from: 1n, bps: 300 }] }),
    ).toMatch(/start at 0/);
    expect(
      validateProtocolSettings({
        ...settings,
        feeTiers: [
          { from: 0n, bps: 300 },
          { from: 0n, bps: 200 },
        ],
      }),
    ).toMatch(/ascending/);
    expect(validateProtocolSettings({ ...settings, tokenFeeBps: 1_001 })).toMatch(/token fee/);
  });

  it("round-trips the settings datum", () => {
    const datum = {
      current: settings,
      next: { ...settings, paused: true },
      nextApply: 1_800_000_000_000n,
    };
    const cbor = serializeData(encodeSettingsDatum(datum));
    expect(decodeSettingsDatum(cbor)).toEqual(datum);
    const empty = { current: settings, next: null, nextApply: null };
    expect(decodeSettingsDatum(serializeData(encodeSettingsDatum(empty)))).toEqual(empty);
  });

  it("formats rates", () => {
    expect(formatBps(300)).toBe("3%");
    expect(formatBps(225)).toBe("2.25%");
    expect(formatBps(150)).toBe("1.5%");
  });
});
