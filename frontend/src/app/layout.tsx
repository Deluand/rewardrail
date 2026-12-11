import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "RewardRail — Verifiable Merkle Reward Distribution (Cardano Preprod)",
  description:
    "Proof-of-concept dApp for RewardRail: on-chain incentive campaigns with blake2b_256 Merkle proofs, bitmap anti-double-claim, and ContractsLibrary linear vesting on Cardano Preprod.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
