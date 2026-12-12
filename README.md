# RewardRail — Verifiable Merkle Reward Distribution for Cardano

[![CI](https://github.com/Deluand/rewardrail/actions/workflows/ci.yml/badge.svg)](https://github.com/Deluand/rewardrail/actions/workflows/ci.yml)

**Live dApp (Preprod):** https://rewardrail-iota.vercel.app

Open on-chain incentive infrastructure and verifiable reward distribution for Cardano DeFi protocols. Built for the **Cardano Developer Experience Hackathon**.

## Overview

A protocol that wants to reward its users (liquidity providers, stakers, token holders, testers) normally sends hundreds of transactions, or trusts a custodial airdrop tool. RewardRail replaces that with **one on-chain campaign**. Users then **pull** their own reward with a Merkle proof.

1. **Build the distribution:** paste a list, or take a **snapshot of an on-chain token** (LP tokens, governance tokens, NFTs). RewardRail reads every holder, skips script addresses (DEX pools, vaults) that cannot sign a claim, and splits the pool **by balance or equally**. The amounts add up to exactly the pool, and holders whose share would be dust are left out.
2. **Commit it on-chain:** the whole distribution becomes a 32-byte `blake2b_256` Merkle root, stored in a campaign UTxO identified by a one-shot **thread NFT**. Storage is constant whether there are 2 recipients or 2,048.
3. **Claim:** each recipient signs one transaction with their proof. The Aiken validator checks:
   - the proof against the root;
   - the claimant's signature;
   - that the claimant's bit in the on-chain **claim bitmap** is unset, so every reward can be claimed exactly once.

   Payout is **instant**, or locked in the **ContractsLibrary linear vesting** contract.
4. **Close safely:** only after the deadline can the creator close the campaign, burn the thread NFT and reclaim what is left. There is no early rug-pull. The creator can also publish a new root per epoch and top up the funds (`UpdateRoot`).

### Design details that matter

- **Every claim stays payable.** Cardano requires each output to hold a minimum of ADA, and that minimum grows with the datum. `createCampaign` locks a **min-ADA reserve** sized for the campaign's largest possible state (a full 2,048-bit bitmap), computed from the live `coinsPerUTxOByte`. The last claim can therefore always leave a valid continuing output. The reserve returns to the creator on close. See spec invariant 6.
- **ContractsLibrary composition:**
  - `vesting/linear` locks vested rewards for the claimant;
  - `settings/reference` holds the protocol's governance state: the **fee schedule**, the **treasury** and an emergency **pause**. Changes take two signed steps (propose, then apply after a timelock).
- **Protocol fee, enforced on-chain.** Funding a campaign (creation or top-up) pays a fee to the treasury, checked by the validator against the settings. Rates follow [Merkl's published schedule](https://docs.merkl.xyz/distribute-with-merkl/fee-model), as marginal brackets per funding: **3%** up to 10,000 ADA, **2.25%** to 100,000, **1.75%** to 1,000,000, **1.5%** above. Token campaigns pay 3% in the token, and every funding pays at least **5 ADA**. Claims are never charged. Each fee output carries its campaign id as inline datum, so revenue is auditable per campaign.
- **Staking on idle budgets.** Campaign UTxOs must carry the protocol's staking key, so ADA waiting to be claimed earns staking rewards for the treasury. Delegation never changes who can spend it.
- **One campaign per transaction.** Payout, vesting and fee checks inspect transaction outputs. Requiring exactly one campaign input per spend (and none in a creation) rules out double satisfaction, where one output would satisfy two campaigns.
- **Governance cannot trap funds.** The pause stops claims and new funding, but closing an expired campaign always works.
- **Wallet resilience:** transactions are built against chain state through the provider, not stale wallet caches. Each step waits for confirmation, so back-to-back actions work in Lace.

## Team

- **Agustín** — [@Deluand](https://github.com/Deluand)
- **Lautaro** — [@CodeSquar](https://github.com/CodeSquar)

## Architecture

Scaffolded with [`cardano-init`](https://github.com/input-output-hk/cardano-init). The components compose only through `blueprint/plutus.json` and `.env`.

```text
rewardrail/
├── Justfile        # build / test / clean / frontend
├── .env            # Shared network & devnet connection seam (default: preprod)
├── on-chain/       # Aiken v1.1.24 (Plutus V3, stdlib v4.0.0) validators + ContractsLibrary
├── off-chain/      # MeshJS SDK: Merkle engine, snapshot builder, transaction builders
├── devnet/         # Yaci DevKit ephemeral devnet for end-to-end tests
├── frontend/       # Next.js dApp (CIP-30 wallets, Preprod)
├── blueprint/      # Generated CIP-57 blueprint (plutus.json, build artifact)
└── spec/           # Protocol specification
```

- **`on-chain/`:** the `campaign` multivalidator (mint and spend: `Claim`, `UpdateRoot`, `Close`), `reward_vesting` (ContractsLibrary linear vesting) and `protocol_settings` (ContractsLibrary settings).
- **`off-chain/`:** a framework-agnostic TypeScript library, `rewardrail-off-chain`, used by both the frontend and Node scripts.
- **`frontend/`:** the dApp. A server-side proxy keeps the provider key off the client and forwards only the Blockfrost routes the app needs.

## Quick start

Requirements: [Aiken](https://aiken-lang.org) v1.1.24, [just](https://just.systems), and Node.js 20 or newer.

```bash
just build      # compile validators (emits blueprint/plutus.json) and the off-chain library
just test       # Aiken tests, off-chain tests, and the devnet end-to-end round-trip

cp .env.example .env.local   # add DEMETER_API_KEY (or BLOCKFROST_PROJECT_ID) for Preprod
just frontend                # http://localhost:3000
```

On Windows, run `just` from Git Bash, or add Git's `bin` folder (which provides `sh`) to your `PATH`.

You need a CIP-30 wallet on **Preprod**, for example [Lace](https://www.lace.io), funded from the [Preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

## Tests

| Suite | What it covers |
|---|---|
| `on-chain` (Aiken, 45 tests) | Thread-NFT minting rules; ADA and native-token claims; forged Merkle proofs; double-claim rejection; missing claimant signature; draining the campaign; vesting payout and attempts to bypass it; pause via settings; `UpdateRoot` authorization; close before and after the deadline; **fee brackets, minimum and token fee; untagged or short fee payments; missing settings reference; creation while paused; wrong staking credential; two campaigns sharing one payout (double satisfaction); top-ups without fee**; settings validation; bitmap and Merkle primitives |
| `off-chain` (Vitest) | Merkle tree and proofs, MSB-first bitmap, campaign ID derivation, min-ADA reserve sizing, refusal of claims that would break min-ADA, snapshot grouping and exclusion, exact pro-rata and equal allocation, **fee math identical to the validator, settings datum round-trip** |
| `devnet` (Yaci DevKit) | End to end on a live local chain: **deploy ContractsLibrary settings → create a campaign paying the fee (tagged output checked) → claim with proof → double claim blocked → update root and top up (fee again) → propose and apply a pause → claims refused → close after the deadline** |

[CI](.github/workflows/ci.yml) runs `just build` and `just test` on Ubuntu with `CARDANO_INIT_REQUIRE_DEVNET=1`, so a green badge means the devnet came up and the round-trip actually ran. Yaci DevKit supports only Linux x64 and macOS arm64, so on Windows the devnet suite skips locally and runs in CI.

## SDK usage

```ts
import {
  RewardRailContract,
  buildMerkleTree,
  snapshotHolders,
  allocateProRata,
  PREPROD_DEPLOYMENT,
} from "rewardrail-off-chain";

// 1. Who gets what: every holder of an LP token, split by balance.
const snap = await snapshotHolders(provider, lpTokenUnit, { exclude: [treasuryAddress] });
const plan = allocateProRata(snap.holders, 1_000_000_000n); // 1,000 ADA

// 2. Commit the distribution on-chain.
const tree = buildMerkleTree(plan.entries);
const contract = new RewardRailContract({
  provider,
  wallet,
  network: "preprod",
  deployment: PREPROD_DEPLOYMENT, // settings (fees, pause) + staking key
});
const quote = await contract.quoteFee(plan.allocated); // what the treasury will receive
const { builtTx, campaignId, reserveLovelace, fee } = await contract.createCampaign({
  merkleRoot: tree.root,
  rewardAmount: plan.allocated,
  deadline: BigInt(Date.now() + 7 * 24 * 3600_000),
});
```

## Preprod deployment (Plutus V3)

| Contract | Policy ID / Script hash | Preprod address |
|---|---|---|
| **Campaign** (`campaign.mint` / `campaign.spend`) | [`3923622a52c64e654a5e0e992a0159d6396e420ab8d045721f044284`](https://preprod.cardanoscan.io/tokenPolicy/3923622a52c64e654a5e0e992a0159d6396e420ab8d045721f044284) | [`addr_test1zqujxc322tryue22tc8fj2spt8trjmjzp2udq3tjruzy9p9yhuh38n80ua6dgkstn92k0ya28st9nyttygmejpyhtmuq8385va`](https://preprod.cardanoscan.io/address/addr_test1zqujxc322tryue22tc8fj2spt8trjmjzp2udq3tjruzy9p9yhuh38n80ua6dgkstn92k0ya28st9nyttygmejpyhtmuq8385va) (delegated to the protocol staking key) |
| **Protocol settings** (ContractsLibrary, `protocol_settings`) | [`8be933c6d557a33c1b8d7f25e16340f2c3cc0dce8022079df5967f50`](https://preprod.cardanoscan.io/tokenPolicy/8be933c6d557a33c1b8d7f25e16340f2c3cc0dce8022079df5967f50) | [`addr_test1wz97jv7x64t6x0qm34ljtctrgrev8nqde6qzypua7kt875qvdyanw`](https://preprod.cardanoscan.io/address/addr_test1wz97jv7x64t6x0qm34ljtctrgrev8nqde6qzypua7kt875qvdyanw) |
| **Linear vesting** (ContractsLibrary, `reward_vesting.spend`) | `67a4d7b11b0d396382f06ca2550a1f6211ae517d34f4f4a56df610a3` | [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) |

The settings were deployed in transaction [`b90aea8d…8ed6`](https://preprod.cardanoscan.io/transaction/b90aea8d7f9c04c2b23eac3ce350e8fbf2e0ca75fdfa34f1391a88d9e77b8ed6). Campaign UTxOs delegate with the staking address [`stake_test1uzjt7tcnenh7wax5tg9ej4t8jw4rc9jej94jydueqjt4a7qsg4j6c`](https://preprod.cardanoscan.io/stakekey/stake_test1uzjt7tcnenh7wax5tg9ej4t8jw4rc9jej94jydueqjt4a7qsg4j6c). The parameters that fix these hashes are published as `PREPROD_DEPLOYMENT` in [`off-chain/src/deployments.ts`](off-chain/src/deployments.ts). The dApp's **Protocol** tab reads the live fee schedule, treasury, pause state and delegation from the chain.

## Pitch

[`pitch/RewardRail-pitch.pdf`](pitch/RewardRail-pitch.pdf): problem, solution, security, business model and profitability scenarios (source: [`pitch/pitch.html`](pitch/pitch.html)).

### Component commands

```bash
just build-on-chain     # Compile Aiken validators and update blueprint/plutus.json
just test-on-chain      # Run Aiken tests
just build-off-chain    # Bundle the blueprint and compile the MeshJS library
just test-off-chain     # Run off-chain Vitest tests
just test-integration   # Ephemeral Yaci devnet, end-to-end round-trip, teardown
just clean              # Remove build artifacts and the generated blueprint
```

## Network configuration

The default network is **Preprod** (`CARDANO_NETWORK` in [`.env`](.env)).

- **Local devnet:** `just -f devnet/Justfile dev` starts a persistent Yaci DevKit chain and writes `INDEXER_URL` to `.env`. Off-chain code then routes to it automatically.
- **Public networks:** when `INDEXER_URL` is blank, the off-chain helpers and the frontend use Demeter's Blockfrost-compatible API with `DEMETER_API_KEY`, or Blockfrost with `BLOCKFROST_PROJECT_ID`, both from `.env.local`. Demeter ports use `https://cardano-preprod.blockfrost-m1.dmtr.host` without `/api/v0`.

## Third-party work

Built on open-source components, used as dependencies and not copied into this repository:
- [cardano-init](https://github.com/input-output-hk/cardano-init): project scaffold (the first commit);
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library): `vesting/linear` and `settings/reference`;
- [Aiken stdlib](https://github.com/aiken-lang/stdlib);
- [MeshJS](https://meshjs.dev);
- [Yaci DevKit](https://devkit.yaci.xyz);
- [Next.js](https://nextjs.org).
