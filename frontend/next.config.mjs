import { fileURLToPath } from "node:url";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Don't let `next dev` write AGENTS.md (AI-agent instructions) into the repo.
  agentRules: false,
  experimental: { agentUpgrade: false },
  transpilePackages: ["rewardrail-off-chain"],
  // The off-chain library is a local package one level up (`file:../off-chain`),
  // so Turbopack must treat the repository root as the project root to resolve it.
  turbopack: {
    root: fileURLToPath(new URL("..", import.meta.url)),
  },
};

export default nextConfig;
