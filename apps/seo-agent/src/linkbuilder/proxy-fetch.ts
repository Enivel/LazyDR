import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import tls from "node:tls";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

const PROXY_CACHE_TTL_MS = 60_000;
let cachedProxyUrl: string | null | undefined;
let cachedProxyAt = 0;

/**
 * 解析当前环境或 macOS 系统代理（如 Clash/Mihomo 127.0.0.1:7897），
 * 解决 Node.js 内置 fetch 默认不读取 macOS 系统代理导致海外站直连超时/TLS 复位的根因。
 */
export function detectSystemProxyUrl(forceRefresh = false): string | null {
  if (process.env.PUBLISH_SYSTEM_PROXY === "false") return null;
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";
  if (envProxy.trim()) return envProxy.trim();

  if (!forceRefresh && cachedProxyUrl !== undefined && Date.now() - cachedProxyAt < PROXY_CACHE_TTL_MS) {
    return cachedProxyUrl;
  }
  cachedProxyAt = Date.now();
  if (process.platform !== "darwin") {
    cachedProxyUrl = null;
    return null;
  }
  try {
    const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 });
    const httpsOn = /HTTPSEnable\s*:\s*1/.test(out);
    const httpsHost = /HTTPSProxy\s*:\s*(\S+)/.exec(out)?.[1];
    const httpsPort = /HTTPSPort\s*:\s*(\d+)/.exec(out)?.[1];
    if (httpsOn && httpsHost && httpsPort) {
      cachedProxyUrl = `http://${httpsHost}:${httpsPort}`;
      return cachedProxyUrl;
    }
    const httpOn = /HTTPEnable\s*:\s*1/.test(out);
    const httpHost = /HTTPProxy\s*:\s*(\S+)/.exec(out)?.[1];
    const httpPort = /HTTPPort\s*:\s*(\d+)/.exec(out)?.[1];
    if (httpOn && httpHost && httpPort) {
      cachedProxyUrl = `http://${httpHost}:${httpPort}`;
      return cachedProxyUrl;
    }
  } catch {
    /* ignore scutil failure */
  }
  cachedProxyUrl = null;
  return null;
}

function isBypassHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(h)
  );
}

function normalizeHeaders(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((v, k) => { out[k] = v; });
  } else if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) out[k] = v;
  } else {
    for (const [k, v] of Object.entries(initHeaders)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

function bodyToBuffer(body: BodyInit | null | undefined): Buffer | null {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  return Buffer.from(String(body), "utf8");
}

function decodeBodyBuffer(raw: Buffer, contentEncoding: string): Buffer {
  const enc = contentEncoding.toLowerCase();
  if (!raw.length || !enc) return raw;
  try {
    if (enc.includes("gzip")) return gunzipSync(raw);
    if (enc.includes("br")) return brotliDecompressSync(raw);
    if (enc.includes("deflate")) return inflateSync(raw);
  } catch {
    /* fall back to raw buffer if truncated */
  }
  return raw;
}

const MAX_PROXY_BODY_BYTES = 1_048_576;

function singleProxiedRequest(
  targetUrl: string,
  proxyUrl: string,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | null,
  signal?: AbortSignal | null,
): Promise<{ status: number; statusText: string; headers: Headers; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const proxyHost = proxy.hostname;
    const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
    const proxyAuth =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`
        : null;

    let settled = false;
    const cleanup = () => {
      try { tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      try { activeReq?.destroy(); } catch {}
      try { connectReq?.destroy(); } catch {}
    };
    const done = (err: Error | null, value?: { status: number; statusText: string; headers: Headers; body: Buffer }) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      if (err) reject(err);
      else resolve(value!);
    };

    let activeReq: http.ClientRequest | null = null;
    let connectReq: http.ClientRequest | null = null;
    let tunnelSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;

    const onAbort = () => {
      const err = new DOMException("The operation was aborted due to timeout", "AbortError");
      done(err);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const reqHeaders: Record<string, string> = {
      "Accept-Encoding": "gzip, deflate, br",
      Connection: "close",
      ...headers,
    };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-length")) {
      reqHeaders["Content-Length"] = String(bodyBuf.byteLength);
    }

    const handleResponse = (res: http.IncomingMessage) => {
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else {
          respHeaders.set(k, v);
        }
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      res.on("data", (chunk: Buffer) => {
        if (total >= MAX_PROXY_BODY_BYTES) {
          truncated = true;
          return;
        }
        const remain = MAX_PROXY_BODY_BYTES - total;
        if (chunk.byteLength > remain) {
          chunks.push(chunk.subarray(0, remain));
          total += remain;
          truncated = true;
        } else {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      });
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        const decoded = truncated ? raw : decodeBodyBuffer(raw, String(res.headers["content-encoding"] ?? ""));
        respHeaders.delete("content-encoding");
        respHeaders.delete("content-length");
        done(null, {
          status: res.statusCode ?? 200,
          statusText: res.statusMessage ?? "",
          headers: respHeaders,
          body: decoded,
        });
      });
      res.on("error", (err) => done(err));
    };

    if (target.protocol === "http:") {
      if (proxyAuth) reqHeaders["Proxy-Authorization"] = proxyAuth;
      reqHeaders.Host = target.host;
      activeReq = http.request(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: target.href,
          headers: reqHeaders,
        },
        handleResponse,
      );
      activeReq.on("error", (err) => {
        if (/ECONNREFUSED/i.test(err.message)) cachedProxyUrl = undefined;
        done(err);
      });
      if (bodyBuf) activeReq.write(bodyBuf);
      activeReq.end();
      return;
    }

    // HTTPS 目标：先向本地 HTTP 代理发起 CONNECT 隧道，再在隧道上显式建立 TLS 连接
    const targetPort = Number(target.port) || 443;
    const authority = `${target.hostname}:${targetPort}`;
    connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
    });
    connectReq.on("connect", (res, socket, head) => {
      tunnelSocket = socket;
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      socket.on("error", (err) => done(err));
      tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });
      tlsSocket.on("error", (err) => done(err));
      activeReq = https.request(
        {
          host: target.hostname,
          port: targetPort,
          agent: false,
          createConnection: () => tlsSocket!,
          method,
          path: `${target.pathname}${target.search}`,
          headers: { ...reqHeaders, Host: target.host },
        },
        handleResponse,
      );
      activeReq.on("error", (err) => done(err));
      if (bodyBuf) activeReq.write(bodyBuf);
      activeReq.end();
    });
    connectReq.on("error", (err) => {
      if (/ECONNREFUSED/i.test(err.message)) cachedProxyUrl = undefined;
      done(err);
    });
    connectReq.end();
  });
}

/**
 * 兼容标准 Web `fetch` 签名的系统代理感知请求函数：
 * - 回环/内网地址或无代理环境自动直连原生 `fetch`；
 * - 检测到环境或 macOS 系统代理（如 Clash 127.0.0.1:7897）时自动走代理隧道，避免海外站点大面积超时误判。
 */
export async function proxyFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const initialUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let parsed: URL;
  try {
    parsed = new URL(initialUrl);
  } catch {
    return fetch(input, init);
  }
  const proxyUrl = detectSystemProxyUrl();
  if (!proxyUrl || isBypassHost(parsed.hostname) || !/^https?:$/.test(parsed.protocol)) {
    return fetch(input, init);
  }

  let currentUrl = parsed.href;
  let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const baseHeaders = normalizeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  let bodyBuf = bodyToBuffer(init?.body);
  const redirectMode = init?.redirect ?? "follow";

  for (let hop = 0; hop <= 5; hop++) {
    const res = await singleProxiedRequest(currentUrl, proxyUrl, method, baseHeaders, bodyBuf, init?.signal);
    const loc = res.headers.get("location");
    if (redirectMode === "follow" && loc && [301, 302, 303, 307, 308].includes(res.status) && hop < 5) {
      const nextUrl = new URL(loc, currentUrl).href;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        bodyBuf = null;
        delete baseHeaders["Content-Type"];
        delete baseHeaders["content-type"];
      }
      currentUrl = nextUrl;
      continue;
    }
    const statusForResponse = [204, 205, 304].includes(res.status) ? res.status : res.status;
    const responseBody = [204, 205, 304].includes(statusForResponse) ? null : new Uint8Array(res.body);
    const webRes = new Response(responseBody, {
      status: statusForResponse,
      statusText: res.statusText,
      headers: res.headers,
    });
    try {
      Object.defineProperty(webRes, "url", { value: currentUrl, configurable: true });
    } catch { /* ignore */ }
    return webRes;
  }
  throw new Error("Too many redirects");
}
