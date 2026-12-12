import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config as loadDotenv } from "dotenv";

let envLoaded = false;

function ensureRootEnvLoaded() {
  if (envLoaded) return;
  envLoaded = true;
  // Local development reads the repo-root env files. On a host (Vercel) the
  // variables come from the platform, so these paths are excluded from tracing.
  const candidates = [
    resolve(/*turbopackIgnore: true*/ process.cwd(), "..", ".env.local"),
    resolve(/*turbopackIgnore: true*/ process.cwd(), "..", ".env"),
    resolve(/*turbopackIgnore: true*/ process.cwd(), ".env.local"),
    resolve(/*turbopackIgnore: true*/ process.cwd(), ".env"),
  ];
  for (const p of candidates) {
    if (existsSync(/*turbopackIgnore: true*/ p)) {
      loadDotenv({ path: /*turbopackIgnore: true*/ p, override: false, quiet: true });
    }
  }
}

export type UpstreamProvider =
  | { ok: true; kind: "demeter" | "blockfrost"; baseUrl: string; headers: Record<string, string>; network: string }
  | { ok: false; error: string };

export function getUpstreamProvider(): UpstreamProvider {
  ensureRootEnvLoaded();
  const network = (process.env.CARDANO_NETWORK ?? "preprod").trim() || "preprod";
  const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();
  const blockfrostId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();

  if (demeterKey) {
    const customUrl = (process.env.DEMETER_BLOCKFROST_URL ?? "").trim();
    const baseUrl = (
      customUrl || `https://cardano-${network}.blockfrost-m1.dmtr.host`
    ).replace(/\/+$/, "");
    return {
      ok: true,
      kind: "demeter",
      baseUrl,
      headers: { "dmtr-api-key": demeterKey },
      network,
    };
  }

  if (blockfrostId) {
    return {
      ok: true,
      kind: "blockfrost",
      baseUrl: `https://cardano-${network}.blockfrost.io/api/v0`,
      headers: { project_id: blockfrostId },
      network,
    };
  }

  return {
    ok: false,
    error:
      "Missing DEMETER_API_KEY or BLOCKFROST_PROJECT_ID. Copy .env.example to .env.local at the repo root and add your Preprod key.",
  };
}
