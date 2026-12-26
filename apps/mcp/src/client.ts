import { request } from "node:http";

export class SeoApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "SeoApiError";
    this.status = status;
    this.body = body;
  }
}

export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

function localPort(value: string) {
  if (!/^[1-9]\d{3,4}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
    throw new SeoApiError("本地工作台和 API 需要有效的本机端口。", 0);
  }
  return Number(value);
}

export function getBaseUrl(): string {
  const raw = process.env.SEO_AGENT_BASE_URL ?? `http://127.0.0.1:${process.env.SEO_LOCAL_AGENT_PORT ?? "4111"}`;
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{3,4})\/?$/.exec(raw);
  if (!match || match[0] !== raw) throw new SeoApiError("SEO_AGENT_BASE_URL 仅允许本机 http://127.0.0.1 或 localhost 加实际端口。", 0);
  const port = localPort(match[1]);
  if (process.env.SEO_LOCAL_AGENT_PORT != null && port !== localPort(process.env.SEO_LOCAL_AGENT_PORT)) {
    throw new SeoApiError("MCP 的 API 端口配置不一致，请核对本机工作台。", 0);
  }
  return `http://127.0.0.1:${port}`;
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  if (!path.startsWith("/api/publish/") || /[?#\\]|%2f|%5c|%00/i.test(path) ||
      path.slice(1).split("/").some((part) => !part || /^(?:\.|%2e){1,2}$/i.test(part))) {
    throw new SeoApiError("本地 API 路径无效。", 0);
  }
  const url = new URL(getBaseUrl() + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null && String(item) !== "") {
            url.searchParams.append(key, String(item));
          }
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

// 只使用经严格校验的 IPv4 环回地址，绕过系统代理且绝不跟随重定向。
function localRequest(url: string, method: string, timeout: number, payload?: string, identity = false) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const req = request(url, {
      agent: false, method, signal: AbortSignal.timeout(timeout),
      headers: { Accept: "application/json", ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
    }, (res) => {
      const status = res.statusCode ?? 0;
      res.on("error", () => reject(new SeoApiError("本机 API 响应中断。", 0)));
      if ((status >= 300 && status < 400) || !/^application\/json(?:\s*;|$)/i.test(res.headers["content-type"] ?? "")) {
        reject(new SeoApiError("本机服务返回重定向或非 JSON 数据，已停止。", status));
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (identity && size > 16_384) {
          reject(new SeoApiError("本机身份响应异常。", 0));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new SeoApiError("本机 API 未返回有效的 JSON。", status)); }
      });
    });
    req.on("error", () => reject(new SeoApiError("无法连接本机 LazyDR，请检查 pnpm services 和端口。", 0)));
    req.end(payload);
  });
}

async function verifyWorkbench(base: string) {
  const webPort = localPort(process.env.SEO_LOCAL_WEB_PORT ?? "3100");
  const agentPort = Number(new URL(base).port);
  if (webPort === agentPort) throw new SeoApiError("API 与工作台端口必须不同。", 0);
  const me = await localRequest(`http://127.0.0.1:${webPort}/api/auth/me`, "GET", 5000, undefined, true);
  const user = me.data as Record<string, unknown> | null;
  if (me.status !== 200 || user?.mode !== "local" || user.role !== "admin" || user.isAdmin !== true ||
      user.authenticated !== false || user.tenant !== null || user.agentPort !== agentPort ||
      typeof user.localInstance !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(user.localInstance)) {
    throw new SeoApiError("未确认本机管理员工作台与 API 端口。请用同一份 LazyDR 的 pnpm services 启动。", 0);
  }
  const health = await localRequest(`${base}/health`, "GET", 5000, undefined, true);
  const service = health.data as Record<string, unknown> | null;
  if (health.status !== 200 || service?.ok !== true || service.service !== "seo-agent" || service.mode !== "local" ||
      service.webPort !== webPort || service.localInstance !== user.localInstance) {
    throw new SeoApiError("API 与本机工作台不属于同一次启动，已停止操作。", 0);
  }
}

export async function apiRequest<T = unknown>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  options?: {
    query?: Record<string, QueryValue>;
    body?: unknown;
    timeoutMs?: number;
  },
): Promise<T> {
  const url = buildUrl(path, options?.query);
  await verifyWorkbench(new URL(url).origin);
  const payload = method === "GET" || method === "DELETE" ? undefined : JSON.stringify(options?.body ?? {});
  const { status, data: parsed } = await localRequest(url, method, options?.timeoutMs ?? 120_000, payload);
  if (status < 200 || status >= 300) {
    const message = parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
      ? parsed.error : "请检查请求与本机 API 状态";
    throw new SeoApiError(`SEO 服务返回错误 (${status})：${message}`, status, parsed);
  }
  return parsed as T;
}

export function okResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
  };
}
