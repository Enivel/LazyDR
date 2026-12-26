import { NextRequest, NextResponse } from "next/server";

import { localAgentOrigin } from "@/lib/local-agent";
type Context = { params: Promise<{ path: string[] }> };

/** 允许本机、私有局域网以及显式配置的公网 SaaS 域名访问（防跨站请求伪造） */
function isAllowedHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  const configuredOrigins = (process.env.ALLOWED_PUBLIC_ORIGINS || process.env.PUBLIC_APP_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of configuredOrigins) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(item) ? item : `https://${item}`);
      if (parsed.hostname.toLowerCase() === host) return true;
    } catch { /* ignore */ }
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** 优先读取浏览器实际访问的 Host 头，兼容 next start -H 0.0.0.0 下的局域网访问 */
function resolveRequestHost(request: NextRequest): { host: string; hostname: string; port: string } {
  const headerHost = request.headers.get("x-forwarded-host") || request.headers.get("host");
  if (headerHost) {
    try {
      const parsed = new URL(`http://${headerHost}`);
      return { host: parsed.host, hostname: parsed.hostname, port: parsed.port };
    } catch { /* fall through */ }
  }
  return { host: request.nextUrl.host, hostname: request.nextUrl.hostname, port: request.nextUrl.port };
}

async function proxy(request: NextRequest, context: Context) {
  const localOrigin = localAgentOrigin();
  const agentApiUrl = localOrigin || process.env.CF_SAAS_API_URL?.replace(/\/+$/, "");
  if (!agentApiUrl) return NextResponse.json({ error: "请使用本地工作台入口或已配置的云端服务" }, { status: 403 });
  const reqHost = resolveRequestHost(request);
  if (!isAllowedHost(reqHost.hostname))
    return NextResponse.json(
      { error: "未授权的访问域名" },
      { status: 403 },
    );
  if (!["GET", "HEAD"].includes(request.method)) {
    const origin = request.headers.get("origin");
    try {
      if (
        request.headers.get("sec-fetch-site") === "cross-site" ||
        (origin &&
          (!isAllowedHost(new URL(origin).hostname) ||
            new URL(origin).host !== reqHost.host))
      ) {
        return NextResponse.json(
          { error: "不允许跨站点修改发布任务" },
          { status: 403 },
        );
      }
    } catch {
      return NextResponse.json({ error: "无效的请求来源" }, { status: 403 });
    }
    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    )
      return NextResponse.json({ error: "请使用 JSON 请求" }, { status: 415 });
  }
  const { path } = await context.params;
  if (path[0] === "dataforseo" || path[0] === "cloud") {
    const local = (hostname: string) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname.toLowerCase());
    const host = request.headers.get("host");
    const client = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (!localOrigin || !local(reqHost.hostname) || !host || host !== reqHost.host ||
        (client && !local(client) && client !== "::ffff:127.0.0.1") ||
        !local(new URL(agentApiUrl).hostname)) {
      return NextResponse.json({ error: (path[0] === "cloud" ? "公共外链库连接" : "DataForSEO") + "仅允许通过本机工作台管理" }, { status: 403 });
    }
  }
  if (path.some((part) => !part || part === "." || part === "..")) {
    return NextResponse.json({ error: "无效的请求路径" }, { status: 400 });
  }
  const forwardHeaders: Record<string, string> = { "Content-Type": "application/json" };
  const cookie = request.headers.get("cookie");
  if (!localOrigin && cookie) forwardHeaders.Cookie = cookie;
  const auth = request.headers.get("authorization");
  if (!localOrigin && auth) forwardHeaders.Authorization = auth;

  try {
    const response = await fetch(
      `${agentApiUrl}/api/publish/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`,
      {
        method: request.method,
        ...(localOrigin ? { redirect: "error" as const } : {}),
        headers: forwardHeaders,
        ...(request.method === "GET" || request.method === "HEAD"
          ? {}
          : { body: await request.text() }),
        cache: "no-store",
        // 实时画面是无限流，不能设超时；其余按接口设上限
        ...(path.join("/").endsWith("/stream")
          ? {}
          : {
              signal: AbortSignal.timeout(
                path.join("/") === "jobs/audit-uncertain"
                  ? 300_000
                  : path.join("/") === "projects/generate-profile" ||
                      path.join("/") === "projects/capture-media" ||
                      path.at(-1) === "verify"
                    ? 150_000
                    : 30_000,
              ),
            }),
      },
    );
    // MJPEG/SSE 这类无限流必须原样透传 body，不能用 arrayBuffer 攒完再发
    const contentType = response.headers.get("content-type") ?? "application/json";
    if (contentType.startsWith("multipart/x-mixed-replace") || contentType.startsWith("text/event-stream")) {
      return new NextResponse(response.body, {
        status: response.status,
        headers: { "Content-Type": contentType, "Cache-Control": "no-store, no-cache" },
      });
    }
    // arrayBuffer keeps binary responses such as job screenshots intact.
    return new NextResponse(await response.arrayBuffer(), {
      status: response.status,
      headers: {
        "Content-Type":
          response.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "外链服务暂时无法连接，请确认 SEO 服务运行正常后重试。" },
      { status: 502 },
    );
  }
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
