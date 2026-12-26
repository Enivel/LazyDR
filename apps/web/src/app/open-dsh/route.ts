import { NextRequest, NextResponse } from "next/server";
import { localAgentOrigin } from "@/lib/local-agent";

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function GET(request: NextRequest) {
  const agentApiUrl = localAgentOrigin();
  if (!agentApiUrl) return NextResponse.json({ error: "此入口仅供本地工作台使用" }, { status: 403 });
  try {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if (!localHosts.has(request.nextUrl.hostname) || (origin && origin !== request.nextUrl.origin) || (site && !["same-origin", "none"].includes(site))) {
      return NextResponse.json({ error: "请从本机外链工作台打开 dsh" }, { status: 403 });
    }
    const apiUrl = new URL(agentApiUrl);
    if (apiUrl.protocol !== "http:" || !localHosts.has(apiUrl.hostname) || apiUrl.username || apiUrl.password) throw new Error("invalid local SEO service");
    const upstream = await fetch(new URL("/api/dsh/browser-entry", apiUrl), {
      cache: "no-store",
      signal: AbortSignal.timeout(7000),
    });
    if (!upstream.ok) throw new Error("dsh unavailable");
    const payload = await upstream.json() as { url?: unknown };
    if (typeof payload.url !== "string") throw new Error("invalid dsh entry");
    const entry = new URL(payload.url);
    if (entry.protocol !== "http:" || !localHosts.has(entry.hostname) || entry.pathname !== "/" || entry.username || entry.password) throw new Error("invalid dsh entry");
    const response = NextResponse.redirect(entry, 303);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  } catch {
    return NextResponse.json({ error: "dsh 暂时无法打开，请确认外链工作台服务运行正常后重试。" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
