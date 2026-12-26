import { randomUUID, timingSafeEqual } from "node:crypto";

export const inject = ["webServer", "llm", "agentDefaultModel", "connection"];

const MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

function localUrl(raw, name) {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error(`${name} 必须是无凭据的本机 HTTP 地址`);
  }
  return url;
}

function requireLocalRequest(req, port) {
  if (!LOOPBACK.has(req.socket.remoteAddress)) throw new BridgeError(403, "LOCAL_ONLY", "外链模型桥仅供本机服务调用");
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (!allowedHosts.has(req.headers.host)) throw new BridgeError(403, "HOST_REJECTED", "请求主机不匹配");
  if (req.headers.origin) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch { throw new BridgeError(403, "ORIGIN_REJECTED", "请求来源不受信任"); }
    if (origin.protocol !== "http:" || !allowedHosts.has(origin.host)) throw new BridgeError(403, "ORIGIN_REJECTED", "请求来源不受信任");
  }
  if (req.headers["sec-fetch-site"] === "cross-site") throw new BridgeError(403, "ORIGIN_REJECTED", "不接受跨站请求");
}

function requireBridgeAuth(req, secret) {
  if (!secret) throw new BridgeError(503, "BRIDGE_NOT_CONFIGURED", "请为 SEO 服务与 dsh 设置相同的 SEO_DSH_BRIDGE_TOKEN");
  // 模型桥属于服务器之间的调用，浏览器即使同源也不能调用。
  if (req.headers.origin || req.headers["sec-fetch-site"]) throw new BridgeError(403, "SERVER_ONLY", "模型桥仅供 SEO 服务调用");
  const actual = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new BridgeError(401, "UNAUTHORIZED", "模型桥认证失败");
}

async function readRequest(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new BridgeError(415, "CONTENT_TYPE", "请求必须使用 application/json");
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) {
      req.resume();
      throw new BridgeError(413, "REQUEST_TOO_LARGE", "页面观察内容超过模型桥请求上限");
    }
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new BridgeError(400, "INVALID_JSON", "请求不是有效 JSON"); }
  if (!input || Array.isArray(input) || typeof input !== "object" || typeof input.system !== "string" || !input.system.trim() || typeof input.user !== "string" || !input.user.trim()) {
    throw new BridgeError(400, "INVALID_REQUEST", "system 和 user 必须是非空文本");
  }
  if (Object.keys(input).some((key) => !["system", "user", "maxTokens"].includes(key))) throw new BridgeError(400, "INVALID_REQUEST", "请求包含不支持的字段");
  if (input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 256 || input.maxTokens > 16_384)) {
    throw new BridgeError(400, "INVALID_REQUEST", "maxTokens 必须是 256 到 16384 之间的整数");
  }
  return input;
}

/** dsh 的公开 Message 值契约：创建身份后深冻结，避免请求插件修改历史。 */
function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]),
    source: Object.freeze({ kind: "plugin", plugin: "@seo-tools/dsh-seo" }),
  });
}

async function generatePlan(ctx, input, signal) {
  const selection = ctx.agentDefaultModel.currentSelection();
  if (!selection.provider || !selection.model) throw new BridgeError(503, "MODEL_NOT_CONFIGURED", "请先在 dsh 设置中选择可用模型");
  let output = "";
  let finished = false;
  for await (const chunk of ctx.llm.stream({
    ...selection,
    system: `${input.system}\n\n响应必须是单个有效 JSON 对象，不要添加 Markdown 围栏或额外说明。`,
    messages: [userMessage(input.user)],
    maxTokens: input.maxTokens ?? 4096,
    signal,
  })) {
    signal.throwIfAborted();
    if (chunk.type === "text-delta") {
      output += chunk.text;
      if (output.length > MAX_REQUEST_BYTES) throw new BridgeError(502, "MODEL_OUTPUT_TOO_LARGE", "模型输出超过上限");
    }
    if (chunk.type === "finish") {
      if (chunk.reason.kind === "error" || chunk.reason.kind === "aborted") {
        const code = chunk.reason.failure?.code;
        if (code === "AUTH") throw new BridgeError(503, "MODEL_AUTH", "dsh 模型认证失败，请检查 dsh 的模型凭据");
        if (code === "RATE_LIMIT") throw new BridgeError(429, "MODEL_RATE_LIMIT", "dsh 模型请求达到速率限制，请稍后继续");
        throw new BridgeError(502, "MODEL_FAILED", "dsh 模型调用失败，请检查模型设置或 dsh 运行日志");
      }
      if (chunk.reason.kind !== "stop") throw new BridgeError(502, "MODEL_INCOMPLETE", "模型没有返回完整结果，请减少输入或提高输出上限");
      finished = true;
    }
  }
  if (!finished) throw new BridgeError(502, "MODEL_INCOMPLETE", "模型响应在完成前中断");
  let plan;
  try { plan = JSON.parse(output.trim()); } catch { throw new BridgeError(502, "MODEL_INVALID_JSON", "模型返回了无效 JSON，本次没有执行浏览器操作"); }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new BridgeError(502, "MODEL_INVALID_JSON", "模型必须返回一个 JSON 对象");
  return plan;
}

/** 正式 Cordis Host 插件：不创建独立进程，不持有浏览器或发布任务。 */
export function apply(ctx, config = {}) {
  if (ctx.webServer.host !== "127.0.0.1") throw new Error("外链工作台必须运行在仅监听 127.0.0.1 的 dsh Web 实例中");
  const workbenchUrl = localUrl(config.workbenchUrl ?? "http://127.0.0.1:3100/publish?embedded=1", "workbenchUrl");
  const seoApiUrl = localUrl(config.seoApiUrl ?? "http://127.0.0.1:4111", "seoApiUrl");
  const secret = process.env.SEO_DSH_BRIDGE_TOKEN?.trim();
  if (secret && secret.length < 32) throw new Error("SEO_DSH_BRIDGE_TOKEN 至少需要 32 个字符");
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 300_000) throw new Error("requestTimeoutMs 必须是 50 到 300000 之间的整数");
  const active = new Set();

  ctx.effect(() => () => {
    for (const controller of active) controller.abort();
    active.clear();
  });

  const route = (path, method, authenticated, handler) => {
    ctx.effect(() => ctx.webServer.register({
      kind: "exact", path,
      async handler(req, res) {
        try {
          requireLocalRequest(req, ctx.webServer.port);
          if (req.method !== method) {
            res.setHeader("allow", method);
            throw new BridgeError(405, "METHOD_NOT_ALLOWED", `此接口只接受 ${method}`);
          }
          if (authenticated) requireBridgeAuth(req, secret);
          await handler(req, res);
        } catch (error) {
          if (error instanceof BridgeError) sendJson(res, error.status, { error: error.code, message: error.message });
          else if (error?.name === "AbortError" || error?.name === "TimeoutError") sendJson(res, 504, { error: "MODEL_TIMEOUT", message: "模型请求已超时或取消，可以稍后继续" });
          else sendJson(res, 502, { error: "BRIDGE_FAILED", message: "dsh 模型桥调用失败，请检查 dsh 模型设置" });
        }
      },
    }));
  };

  route("/seo/config", "GET", false, async (_req, res) => {
    let apiAvailable = false;
    try { apiAvailable = (await fetch(new URL("/health", seoApiUrl), { signal: AbortSignal.timeout(2000) })).ok; } catch { /* 状态请求不影响界面访问。 */ }
    const model = ctx.agentDefaultModel.currentSelection();
    sendJson(res, 200, { workbenchUrl: workbenchUrl.href, apiAvailable, bridgeConfigured: Boolean(secret), provider: model.provider, model: model.model });
  });

  route("/seo/status", "GET", true, async (_req, res) => {
    const model = ctx.agentDefaultModel.currentSelection();
    const available = ctx.llm.listProviders().some((provider) => provider.id === model.provider);
    sendJson(res, 200, { ready: available, provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort, pluginVersion: "0.1.0" });
  });

  route("/seo/browser-entry", "GET", true, async (_req, res) => {
    const url = new URL(ctx.connection.authenticatedUrl(`http://127.0.0.1:${ctx.webServer.port}/`));
    // dsh 的 authenticatedUrl 会清空原 URL 的 hash，必须在生成之后追加。
    url.hash = "seo-workbench";
    // 只交给认证过的本机调用方在内存中跳转，不能记录或展示含令牌的 URL。
    sendJson(res, 200, { url: url.href });
  });

  route("/seo/plan", "POST", true, async (req, res) => {
    const input = await readRequest(req);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new DOMException("模型请求超时", "TimeoutError")), timeoutMs);
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", disconnected);
    active.add(controller);
    try {
      const result = await generatePlan(ctx, input, controller.signal);
      sendJson(res, 200, result);
    } finally {
      clearTimeout(timeout);
      res.off("close", disconnected);
      active.delete(controller);
    }
  });
}
