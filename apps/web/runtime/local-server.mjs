import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { localWorkbench } from "./mode.mjs";
import { buildLocalSkill, buildLocalSetupPrompt } from "./local-skill.mjs";

const bindHost = "127.0.0.1";
const loopbackNames = [bindHost, "localhost"];
function readPort(value, label) {
  if (!/^[0-9]{1,5}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
    throw new Error(`${label} 必须是 1024 到 65535 的端口号`);
  }
  return Number(value);
}

const webPort = readPort(process.env.SEO_LOCAL_WEB_PORT ?? "3100", "SEO_LOCAL_WEB_PORT");
const apiPort = readPort(process.env.SEO_LOCAL_AGENT_PORT ?? "4111", "SEO_LOCAL_AGENT_PORT");
const hosts = new Set(loopbackNames.map((host) => `${host}:${webPort}`));
// Existing dsh workbench embeds our page; this doesn't grant cross-origin API access.
const dshPort = readPort(process.env.SEO_LOCAL_DSH_PORT ?? "3081", "SEO_LOCAL_DSH_PORT");
const dshOrigins = loopbackNames.map((host) => `http://${host}:${dshPort}`);
const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "cf-connecting-ip", "x-real-ip"];
const dev = process.argv.includes("--dev");
process.env.NODE_ENV = dev ? "development" : "production";
process.env.CF_SAAS_API_URL = "";
process.env.SEO_AGENT_API_URL = `http://${bindHost}:${apiPort}`;
const noProxy = [process.env.no_proxy || process.env.NO_PROXY, bindHost, "localhost"].filter(Boolean).join(",");
process.env.NO_PROXY = noProxy;
process.env.no_proxy = noProxy;
Reflect.set(globalThis, localWorkbench, true);

const { default: next } = await import("next");
const app = next({ dev, hostname: bindHost, port: webPort, dir: fileURLToPath(new URL("..", import.meta.url)) });
await app.prepare();
const handle = app.getRequestHandler();

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

const server = createServer((req, res) => {
  const { host, origin, referer } = req.headers;
  const site = req.headers["sec-fetch-site"];
  const method = req.method;
  const readOnly = method === "GET" || method === "HEAD";
  if (req.socket.remoteAddress !== bindHost || req.socket.localAddress !== bindHost ||
      !host || req.headersDistinct.host?.length !== 1 || !hosts.has(host) ||
      forwarded.some((name) => req.headers[name] !== undefined) ||
      !req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
    return send(res, 403, { error: "本地管理后台只允许这台电脑直接访问" });
  }
  const serverOrigin = `http://${host}`;
  const url = new URL(req.url, serverOrigin);
  const path = url.pathname;
  const dshFrame = readOnly && req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "iframe" &&
    (path === "/" || path === "/publish") &&
    dshOrigins.some((source) => referer?.startsWith(source + "/"));
  if ((origin && origin !== serverOrigin) ||
      (!dshFrame && site && site !== "none" && site !== "same-origin")) {
    return send(res, 403, { error: "拒绝跨站访问本地管理后台" });
  }
  if (!readOnly && method !== "DELETE" &&
      req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return send(res, 415, { error: "写操作需要 JSON 请求" });
  }

  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", `frame-ancestors 'self' ${dshOrigins.join(" ")}`);
  if (readOnly && (path === "/login" || path === "/auth/connect")) {
    return send(res, 303, "", { Location: "/" });
  }
  if (readOnly && (path === "/skill.md" || path === "/setup.md")) {
    return send(res, 200, method === "HEAD" ? "" : buildLocalSkill(serverOrigin), {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }
  if (readOnly && path === "/api/bridge/setup-prompt") {
    return send(res, 200, { mode: "local", serverOrigin, prompt: buildLocalSetupPrompt(serverOrigin) });
  }
  if (readOnly && path === "/api/auth/me") {
    // A local role, not an authenticated cloud identity or an account.
    return send(res, 200, { mode: "local", role: "admin", isAdmin: true, authenticated: false, tenant: null });
  }
  if (path.startsWith("/api/auth/") || path.startsWith("/api/bridge/")) {
    return send(res, 404, { error: "此功能仅适用于云端工作台" });
  }
  void handle(req, res).catch((error) => {
    console.error("[本地工作台]", error);
    if (!res.headersSent) send(res, 500, { error: "本地工作台暂时不可用" });
    else res.destroy();
  });
});

// Dev 的 HMR WebSocket 也先核查来源；生产本地模式不处理 Upgrade。
if (dev) {
  const upgrade = app.getUpgradeHandler();
  server.on("upgrade", (req, socket, head) => {
    const { host, origin } = req.headers;
    if (!host || !hosts.has(host) || req.headersDistinct.host?.length !== 1 ||
        req.socket.remoteAddress !== bindHost || req.socket.localAddress !== bindHost ||
        origin !== `http://${host}` || forwarded.some((name) => req.headers[name] !== undefined)) {
      socket.destroy();
      return;
    }
    void upgrade(req, socket, head);
  });
}
server.listen(webPort, bindHost, () => console.log(`LazyDR 本地管理员工作台：http://${bindHost}:${webPort}`));
