import { NextRequest, NextResponse } from "next/server";

const saasApiUrl = (process.env.CF_SAAS_API_URL || process.env.SEO_AGENT_API_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
type Context = { params: Promise<{ path: string[] }> };

async function proxyBridge(request: NextRequest, context: Context) {
  const { path } = await context.params;
  if (path.some((part) => !part || part === "." || part === "..")) {
    return NextResponse.json({ error: "无效的请求路径" }, { status: 400 });
  }
  const targetUrl = `${saasApiUrl}/api/bridge/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`;
  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  const auth = request.headers.get("authorization");
  if (auth) headers.set("authorization", auth);
  const ct = request.headers.get("content-type");
  if (ct) headers.set("content-type", ct);

  try {
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    return new NextResponse(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "本地 Ego 桥接控制服务暂不可用。" }, { status: 502 });
  }
}

export const GET = proxyBridge;
export const POST = proxyBridge;
