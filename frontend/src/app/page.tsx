"use client";

import dynamic from "next/dynamic";

const RewardRailApp = dynamic(() => import("@/components/RewardRailApp"), {
  ssr: false,
  loading: () => (
    <div className="min-h-screen flex items-center justify-center text-slate-400">
      Loading RewardRail (Cardano Preprod)...
    </div>
  ),
});

export default function HomePage() {
  return <RewardRailApp />;
}
