import type { RewardRailDeployment } from "./contract.js";

// Public RewardRail deployments. A deployment is identified by its
// `ContractsLibrary` settings instance (which fixes the settings policy ID,
// and through it the campaign script) and the staking key campaign UTxOs
// delegate with. Policy IDs and addresses are derived from these values by
// `RewardRailContract.getScripts()`.

/** RewardRail on Cardano Preprod. `null` until the settings are deployed. */
export const PREPROD_DEPLOYMENT: RewardRailDeployment | null = null;
