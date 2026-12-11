"use client";

import dynamic from "next/dynamic";
import { LogoMark } from "@/components/ui/icons";

const RewardRailApp = dynamic(() => import("@/components/RewardRailApp"), {
  ssr: false,
  loading: () => (
    <div className="flex min-h-screen items-center justify-center">
      <LogoMark className="h-9 w-9 animate-pulse" />
      <span className="sr-only">Loading RewardRail</span>
    </div>
  ),
});

export default function HomePage() {
  return <RewardRailApp />;
}
