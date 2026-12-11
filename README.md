# RewardRail — Verifiable Merkle Reward Distribution for Cardano

Open on-chain incentive infrastructure and verifiable reward distribution for Cardano DeFi protocols. Built for the **Cardano Developer Experience Hackathon**.

## Overview

**RewardRail** is an open, Merkle-tree-based incentive and reward distribution rail for Cardano:

1. **Create & Fund Campaigns:** Protocols launch incentive campaigns funded with ADA or Cardano native tokens, configuring campaign parameters and protocol-level guardrails.
2. **Track Participation & Compute Rewards:** Off-chain indexers and calculators measure user participation (LP positions, staking, lending, or custom metrics) and compute deterministic reward allocations per epoch or campaign period.
3. **Verify with `blake2b_256` Merkle Trees:** Reward distributions are committed on-chain as compact `blake2b_256` Merkle roots, enabling O(log n) proof verification with minimal on-chain storage and transaction fees.
4. **Claim via Aiken Smart Contracts:** Users submit Merkle proofs to claim their rewards directly on-chain through Plutus V3 validators written in Aiken, featuring:
   - **Bitmap anti-double-claim protection** to efficiently track claimed leaves on-chain without unbounded datum growth.
   - **Composable `ContractsLibrary` integration** leveraging `vesting` (for linear or cliff reward schedules) and `settings` (for protocol parameters and governance controls).

## Team

- **Agustín** — [@Deluand](https://github.com/Deluand)
- **Lautaro** — [@CodeSquar](https://github.com/CodeSquar)

## Architecture

Scaffolded with [`cardano-init`](https://github.com/input-output-hk/cardano-init), RewardRail separates on-chain, off-chain, devnet, and frontend concerns behind clean interface contracts (`blueprint/plutus.json` and `.env`).

```text
rewardrail/
├── Justfile        # Top-level task orchestration (build, test, clean)
├── .env            # Shared network & local devnet connection seam (default: preprod)
├── on-chain/       # Aiken v1.1.24 (Plutus V3, stdlib v4.0.0) validators & ContractsLibrary composition
├── off-chain/      # MeshJS (TypeScript) Merkle engine, tx builders & chain providers
├── devnet/         # Yaci DevKit (TypeScript) local throwaway chain for E2E integration tests
├── frontend/       # Next.js PoC dApp for creating & claiming campaigns on Preprod
├── blueprint/      # Generated CIP-57 Plutus blueprint (plutus.json)
└── spec/           # Protocol specification
```

- **`on-chain/` (Aiken):** Campaign and claim validators implementing `blake2b_256` Merkle proof verification, bitmap anti-double-claim state, and composition with `ContractsLibrary` (`vesting` and `settings`). Building this component produces `blueprint/plutus.json`.
- **`off-chain/` (MeshJS / TypeScript):** Merkle tree generation, proof construction, and transaction builders consuming `blueprint/plutus.json` and connecting to either a local Yaci DevKit instance or Cardano Preprod.
- **`devnet/` (Yaci DevKit / TypeScript):** Local Cardano devnet for rapid iteration and end-to-end integration testing (`just test-integration` or `just -f devnet/Justfile dev`).
- **`frontend/` (Next.js):** Local Proof-of-Concept dApp (`just frontend`) connecting via CIP-30 wallets (e.g. Lace) and a server-side Demeter/Blockfrost proxy to create campaigns, inspect on-chain bitmaps, verify Merkle proofs, and claim rewards on Cardano Preprod.

## Quick Start

Verify your local Cardano development environment, build all components, and run the test suite:

```bash
# Check required toolchain dependencies (Aiken, Node.js, Just, Yaci DevKit, etc.)
cardano-init doctor

# Build all components (compiles on-chain Aiken validators first to emit blueprint/plutus.json)
just build

# Build the blueprint and run on-chain, off-chain, and devnet integration tests
just test

# Run the local Proof-of-Concept frontend against Cardano Preprod (http://localhost:3000)
cp .env.example .env.local   # add your DEMETER_API_KEY (or BLOCKFROST_PROJECT_ID)
just frontend
```

## Preprod Contracts (Plutus V3)

| Contract | Policy ID / Script Hash | Preprod Address |
|---|---|---|
| **Campaign** (`campaign.mint` / `campaign.spend`) | [`107b2604a771207bd65cc01cabc2243093d85d7a88b36bf0141601d2`](https://preprod.cardanoscan.io/tokenPolicy/107b2604a771207bd65cc01cabc2243093d85d7a88b36bf0141601d2) | [`addr_test1wqg8kfsy5acjq77ktnqpe27zyscf8kza02ytx6lszstqr5s8s3qh5`](https://preprod.cardanoscan.io/address/addr_test1wqg8kfsy5acjq77ktnqpe27zyscf8kza02ytx6lszstqr5s8s3qh5) |
| **Linear Vesting** (`ContractsLibrary` `reward_vesting.spend`) | `67a4d7b11b0d396382f06ca2550a1f6211ae517d34f4f4a56df610a3` | [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) |
| **Protocol Settings** (`ContractsLibrary` `protocol_settings`) | Parameterized per deployment (`seed_utxo`, `propose_auth`, `apply_auth`, `apply_delay`) | Derived from deployment UTxO |

### Component-Level Commands

```bash
just build-on-chain     # Compile Aiken validators and update blueprint/plutus.json
just test-on-chain      # Run Aiken unit & property tests
just build-off-chain    # Bundle blueprint and compile MeshJS TypeScript package
just test-off-chain     # Run off-chain Vitest unit tests
just test-integration   # Spin up Yaci DevKit, run E2E smoke test, and tear down
just clean              # Remove build artifacts and generated blueprint
```

## Network Configuration

The default target network is **Preprod**, configured via `CARDANO_NETWORK` in [`.env`](.env):

```bash
CARDANO_NETWORK=preprod
```

- **Local Devnet:** Running `just -f devnet/Justfile dev` starts a persistent Yaci DevKit chain and populates `INDEXER_URL` in `.env`; off-chain code automatically routes to it.
- **Public Networks (`preprod` / `preview` / `mainnet`):** When `INDEXER_URL` is blank, off-chain helpers fall back to Demeter's Blockfrost-compatible API using `DEMETER_API_KEY` (set in `.env.local`; note that Demeter ports use `https://cardano-preprod.blockfrost-m1.dmtr.host` without `/api/v0`).
