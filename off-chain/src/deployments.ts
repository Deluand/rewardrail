import type { RewardRailDeployment } from "./contract.js";

// Public RewardRail deployments. A deployment is identified by its
// `ContractsLibrary` settings instance (which fixes the settings policy ID,
// and through it the campaign script) and the staking key campaign UTxOs
// delegate with. Policy IDs and addresses are derived from these values by
// `RewardRailContract.getScripts()`.

/** RewardRail on Cardano Preprod. */
export const PREPROD_DEPLOYMENT: RewardRailDeployment | null = {
  settings: {
    seedTxHash: "6e187752d48a68817c73fbba732ca3fb02d8a353130c46de999cadc131de5d84",
    seedOutputIndex: 1,
    adminKeyHash: "0893ad2e69d6dd7298cd2af293bafc8dd71edeff3bc61c261219712f",
    applyDelayMs: 0n,
  },
  stakeKeyHash: "a4bf2f13ccefe774d45a0b99556793aa3c1659916b22379904975ef8",
};
