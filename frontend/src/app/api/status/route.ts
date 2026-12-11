import { NextResponse } from "next/server";
import { getUpstreamProvider } from "@/lib/provider-config";

export const dynamic = "force-dynamic";

export async function GET() {
  const upstream = getUpstreamProvider();
  if (!upstream.ok) {
    return NextResponse.json(
      { connected: false, error: upstream.error },
      { status: 503 },
    );
  }

  try {
    const res = await fetch(`${upstream.baseUrl}/blocks/latest`, {
      headers: upstream.headers,
      cache: "no-store",
    });
    if (!res.ok) {
      return NextResponse.json(
        { connected: false, error: `Upstream returned HTTP ${res.status}` },
        { status: 502 },
      );
    }
    const block = (await res.json()) as {
      height?: number;
      epoch?: number;
      slot?: number;
    };
    return NextResponse.json({
      connected: true,
      provider: upstream.kind,
      network: upstream.network,
      height: block.height ?? null,
      epoch: block.epoch ?? null,
      slot: block.slot ?? null,
    });
  } catch (err) {
    return NextResponse.json(
      {
        connected: false,
        error: err instanceof Error ? err.message : "Failed to reach provider",
      },
      { status: 502 },
    );
  }
}
