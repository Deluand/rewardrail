// Library entry point. Re-exports the framework-agnostic RewardRail core so
// the package can be imported from a backend or the Next.js frontend:
//
//   import { RewardRailContract, buildMerkleTree } from "rewardrail-off-chain";
//
// Node-only helpers live behind "rewardrail-off-chain/node".
export * from "./contract.js";
export * from "./deployments.js";
export * from "./fees.js";
export * from "./merkle.js";
export * from "./snapshot.js";
