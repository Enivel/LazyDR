import type { IncomingMessage, ServerResponse } from "node:http";

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const localAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

/** 仅供本机 Web 服务内部取登录入口，不属于浏览器可调用的发布 API。 */
export async function handleDshBrowserEntry(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== "/api/dsh/browser-entry") return false;
  if (!localAddresses.has(request.socket.remoteAddress ?? "") || !localHosts.has(url.hostname) || url.port !== String(request.socket.localPort)) {
    reply(response, 403, { error: "dsh 登录入口仅允许本机服务访问" });
    return true;
  }
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    reply(response, 405, { error: "此接口只接受 GET" });
    return true;
  }
  if (request.headers.origin || request.headers["sec-fetch-site"]) {
    reply(response, 403, { error: "请从工作台的 dsh 入口打开" });
    return true;
  }
  const token = process.env.SEO_DSH_BRIDGE_TOKEN;
  if (!token || token.length < 32) {
    reply(response, 503, { error: "dsh 模型桥尚未配置" });
    return true;
  }
  try {
    const dshUrl = new URL(process.env.SEO_DSH_URL ?? "http://127.0.0.1:3081");
    if (dshUrl.protocol !== "http:" || !localHosts.has(dshUrl.hostname) || dshUrl.username || dshUrl.password) throw new Error("invalid local dsh address");
    const upstream = await fetch(new URL("/seo/browser-entry", dshUrl), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) {
      reply(response, 502, { error: "dsh 暂时无法打开，请确认外链工作台实例运行正常" });
      return true;
    }
    const payload = await upstream.json() as { url?: unknown };
    if (typeof payload.url !== "string") throw new Error("invalid dsh entry");
    const entry = new URL(payload.url);
    if (entry.origin !== dshUrl.origin || entry.pathname !== "/" || entry.username || entry.password) throw new Error("invalid dsh entry");
    // 授权 URL 只在本机服务之间流转，由 /open-dsh 立即跳转，禁止日志输出。
    reply(response, 200, { url: entry.href });
  } catch {
    reply(response, 502, { error: "dsh 暂时无法打开，请确认外链工作台实例运行正常" });
  }
  return true;
}
