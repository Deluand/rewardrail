export const CARDANOSCAN = "https://preprod.cardanoscan.io";

const adaFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** 5000000n -> "5.00" (no unit). Truncates, never rounds up a balance. */
export function formatAdaNumber(lovelace: bigint): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const cents = abs / 10_000n; // 2 decimals, truncated
  const value = Number(cents) / 100;
  return (negative ? "-" : "") + adaFormatter.format(value);
}

export function formatAda(lovelace: bigint): string {
  return `${formatAdaNumber(lovelace)} tADA`;
}

/** "10" / "10.5" -> lovelace. Returns null for anything that is not a positive amount. */
export function parseAda(input: string): bigint | null {
  const trimmed = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{0,6})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const lovelace = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0") || "0");
  return lovelace > 0n ? lovelace : null;
}

/** Exact lovelace → ADA decimal string with no float rounding (e.g. 1500001n → "1.500001"). */
export function lovelaceToAdaString(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export function shortHex(hex: string, head = 6, tail = 6): string {
  if (hex.length <= head + tail + 1) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function shortAddress(addr: string): string {
  return shortHex(addr, 12, 6);
}

/** "in 43 min", "in 2 h", "5 min ago", "3 d ago" */
export function relativeTime(targetMs: number, nowMs: number): string {
  const diff = targetMs - nowMs;
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  let text: string;
  if (abs < minute) text = "less than a minute";
  else if (abs < hour) text = `${Math.round(abs / minute)} min`;
  else if (abs < day) {
    const h = Math.floor(abs / hour);
    const m = Math.round((abs % hour) / minute);
    text = m > 0 && h < 6 ? `${h} h ${m} min` : `${h} h`;
  } else text = `${Math.round(abs / day)} d`;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Number of bits set in a hex bitmap = number of claims recorded on-chain. */
export function countClaims(bitmapHex: string): number {
  let count = 0;
  for (let i = 0; i < bitmapHex.length; i += 2) {
    let byte = parseInt(bitmapHex.slice(i, i + 2), 16);
    while (byte) {
      count += byte & 1;
      byte >>= 1;
    }
  }
  return count;
}
