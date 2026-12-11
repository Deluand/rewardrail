import { NextRequest, NextResponse } from "next/server";
import { getUpstreamProvider } from "@/lib/provider-config";

export const dynamic = "force-dynamic";

// Only the Blockfrost routes the dApp needs are forwarded, so a public
// deployment does not turn the server-side provider key into an open proxy.
const READ_PREFIXES = ["accounts/", "addresses/", "assets/", "blocks/", "epochs/", "scripts/", "txs/"];
const WRITE_PATHS = ["tx/submit", "utils/txs/evaluate"];

function allowed(method: string, path: string): boolean {
  if (path.includes("..")) return false;
  if (method === "GET") return READ_PREFIXES.some((p) => path.startsWith(p));
  if (method === "POST") return WRITE_PATHS.some((p) => path === p || path.startsWith(`${p}?`));
  return false;
}

async function proxyRequest(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  if (!allowed(req.method, path.join("/"))) {
    return NextResponse.json({ error: "Endpoint not available through this proxy." }, { status: 403 });
  }

  const upstream = getUpstreamProvider();
  if (!upstream.ok) {
    return NextResponse.json({ error: upstream.error }, { status: 503 });
  }

  const search = req.nextUrl.search || "";
  const targetUrl = `${upstream.baseUrl}/${path.join("/")}${search}`;

  const headers: Record<string, string> = { ...upstream.headers };
  const contentType = req.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;

  const init: RequestInit = {
    method: req.method,
    headers,
    cache: "no-store",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    const bodyBuf = await req.arrayBuffer();
    init.body = bodyBuf;
  }

  const res = await fetch(targetUrl, init);
  const responseBuf = await res.arrayBuffer();
  const resContentType =
    res.headers.get("content-type") ?? "application/json";

  return new NextResponse(responseBuf, {
    status: res.status,
    headers: { "content-type": resContentType },
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(req, context);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(req, context);
}
