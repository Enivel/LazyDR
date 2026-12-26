import type { IncomingMessage } from "node:http";

const hosts = ["127.0.0.1", "localhost"];
const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "cf-connecting-ip", "x-real-ip"];

/** This process only listens on IPv4 loopback. Check the real socket and the
 * literal Host before dispatching any API, including legacy admin routes. */
export function verifyLocalAgentRequest(request: IncomingMessage) {
  const port = request.socket.localPort;
  const { host, origin } = request.headers;
  if (request.socket.localAddress !== "127.0.0.1" ||
      request.socket.remoteAddress !== "127.0.0.1" ||
      request.headersDistinct.host?.length !== 1 ||
      !hosts.some((name) => host === `${name}:${port}`) ||
      forwarded.some((name) => request.headers[name] !== undefined) ||
      !request.url?.startsWith("/") || request.url.startsWith("//") || request.url.includes("\\")) {
    return { status: 403, error: "本机 SEO API 仅允许回环访问" };
  }
  const allowedOrigins = [port, process.env.SEO_LOCAL_WEB_PORT ?? "3100", process.env.SEO_LOCAL_DSH_PORT ?? "3081"]
    .flatMap((n) => hosts.map((name) => `http://${name}:${n}`));
  const site = request.headers["sec-fetch-site"];
  if ((origin && !allowedOrigins.includes(origin)) || site === "cross-site" || (site === "same-site" && !origin)) {
    return { status: 403, error: "拒绝跨站访问本机 SEO API" };
  }
  if (request.method === "OPTIONS" && !origin) return { status: 403, error: "缺少请求来源" };
  if (!["GET", "HEAD", "DELETE", "OPTIONS"].includes(request.method ?? "") &&
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return { status: 415, error: "写操作需要 JSON 请求" };
  }
  return null;
}
