import { RewardRailContract, hasBundledBlueprint } from "./contract.js";
import { loadEnv } from "./node.js";

if (!hasBundledBlueprint()) {
  console.error(
    "No blueprint bundled. Run `just build-on-chain` first to generate blueprint/plutus.json.",
  );
  process.exit(1);
}

const network = (process.env.CARDANO_NETWORK ?? "preprod") as
  | "preprod"
  | "preview"
  | "mainnet";

const contract = new RewardRailContract({
  provider: undefined as never,
  wallet: undefined as never,
  network,
});

const scripts = contract.getScripts();
console.log(`RewardRail (${network})`);
console.log(`  Campaign Policy ID : ${scripts.campaignPolicyId}`);
console.log(`  Campaign Address   : ${scripts.campaignAddress}`);
console.log(`  Vesting Script Hash: ${scripts.vestingScriptHash}`);
console.log(`  Vesting Address    : ${scripts.vestingAddress}`);

const envRes = loadEnv();
if (!envRes.ok) {
  console.log(`\nEnv not configured for tx submission (missing: ${envRes.missing.join(", ")})`);
} else {
  console.log(`\nProvider configured: ${envRes.env.provider.kind} (${envRes.env.network})`);
}
