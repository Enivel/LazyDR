import { NextRequest, NextResponse } from "next/server";

const saasApiUrl = (process.env.CF_SAAS_API_URL || process.env.SEO_AGENT_API_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
type Context = { params: Promise<{ path: string[] }> };

async function proxyAuth(request: NextRequest, context: Context) {
  const { path } = await context.params;
  if (path.some((part) => !part || part === "." || part === "..")) {
    return NextResponse.json({ error: "无效的请求路径" }, { status: 400 });
  }
  const targetUrl = `${saasApiUrl}/api/auth/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`;
  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  const auth = request.headers.get("authorization");
  if (auth) headers.set("authorization", auth);
  const ct = request.headers.get("content-type");
  if (ct) headers.set("content-type", ct);
  const ua = request.headers.get("user-agent");
  if (ua) headers.set("user-agent", ua);

  try {
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });

    const outHeaders = new Headers();
    const resCt = upstream.headers.get("content-type");
    if (resCt) outHeaders.set("content-type", resCt);
    const location = upstream.headers.get("location");
    if (location) outHeaders.set("location", location);
    outHeaders.set("cache-control", "no-store");

    // 透传多条 Set-Cookie（Google OAuth state 与 Session Cookie）
    const setCookies = typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
    for (const c of setCookies) outHeaders.append("set-cookie", c);

    return new NextResponse(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch {
    return NextResponse.json({ error: "云端鉴权服务暂不可用，请确认 Cloudflare SaaS 服务已启动。" }, { status: 502 });
  }
}

export const GET = proxyAuth;
export const POST = proxyAuth;
export const DELETE = proxyAuth;
