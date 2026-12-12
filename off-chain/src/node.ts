import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  MeshWallet,
  NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { RewardRailContract, type RewardRailDeployment } from "./contract.js";

// Node-only helpers: reading configuration from the environment and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in `node:fs`
// (via dotenv); frontends import the package root ("." -> ./contract).

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible port URL (no `/api/v0` suffix; authenticated
// via `dmtr-api-key` or `project_id` header).
const defaultDemeterUrl = (network: Network) =>
  `https://cardano-${network}.blockfrost-m1.dmtr.host`;

export type ChainProvider = BlockfrostProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "demeter"; url: string; apiKey: string }
  | { kind: "blockfrost"; projectId: string };

export type RewardRailEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: RewardRailEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the shared `../.env`
 * (`CARDANO_NETWORK` + local devnet seam) and gitignored `.env.local` (secrets)
 * without overriding anything already set in `process.env`.
 */
export function loadEnv(
  envFiles = ["../.env.local", "../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS)) {
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  }

  // The connection seam: a local devnet (INDEXER_URL) wins over Demeter/Blockfrost.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = {
      kind: "yaci",
      url: indexerUrl,
      adminUrl: adminUrl || undefined,
    };
  } else {
    const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();
    const blockfrostId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
    if (demeterKey) {
      const customUrl = (process.env.DEMETER_BLOCKFROST_URL ?? "").trim();
      const resolvedNet = network in NETWORK_IDS ? network : "preprod";
      provider = {
        kind: "demeter",
        url: customUrl || defaultDemeterUrl(resolvedNet),
        apiKey: demeterKey,
      };
    } else if (blockfrostId) {
      provider = { kind: "blockfrost", projectId: blockfrostId };
    } else {
      missing.push(
        "DEMETER_API_KEY or BLOCKFROST_PROJECT_ID (or start a local devnet: INDEXER_URL)",
      );
      provider = { kind: "blockfrost", projectId: "" };
    }
  }

  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "demeter") {
    const provider = new BlockfrostProvider(config.url);
    // Attach Demeter's port auth header directly on the underlying axios client.
    const axiosClient = (
      provider as unknown as {
        _axiosInstance?: {
          defaults?: { headers?: { common?: Record<string, string> } };
        };
      }
    )._axiosInstance;
    if (axiosClient?.defaults?.headers?.common) {
      axiosClient.defaults.headers.common["dmtr-api-key"] = config.apiKey;
    }
    return provider;
  }
  return new BlockfrostProvider(config.projectId);
}

/**
 * The network to build for. A public network is known by name; a local devnet
 * is described as a `customNetwork` with its own slot clock.
 */
export async function resolveNetwork(
  env: RewardRailEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) {
      slotLengthMs = Number(genesis.slot_length) * 1000;
    }
    if (Number(genesis?.epoch_length) > 0) {
      epochLength = Number(genesis.epoch_length);
    }
    if (Number.isSafeInteger(genesis?.network_magic)) {
      magic = genesis.network_magic;
    }
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error(
      "The devnet returned no latest block to derive its slot timing",
    );
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/** Wire up provider, mnemonic wallet, and `RewardRailContract` from env. */
export async function createRewardRailContractFromEnv(options: {
  env: RewardRailEnv;
  deployment?: RewardRailDeployment;
}): Promise<{
  contract: RewardRailContract;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env, deployment } = options;
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();

  const contract = new RewardRailContract({
    provider,
    network: await resolveNetwork(env, provider),
    wallet,
    deployment,
  });

  return { contract, wallet, provider };
}

/** Fund an address from Yaci DevKit's faucet (no-op on public networks). */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
