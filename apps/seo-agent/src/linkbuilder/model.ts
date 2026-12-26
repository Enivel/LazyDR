import { existsSync, readFileSync } from "node:fs";
import "../config/env.js";
import { modelEndpoint, readModelConfig, withUnrestrictedPrompt, type ModelConfig } from "../config/model-config.js";

/**
 * One JSON object in, one JSON object out. DeepSeek is called directly by default;
 * PUBLISH_MODEL_PROVIDER=dsh routes through the dsh bridge so dsh's configured model is used instead.
 */
/** The model cannot be used at all (no balance, bad key). Retrying or failing jobs one by one only wastes the queue. */
export class ModelUnavailableError extends Error {
  constructor(readonly reason: "balance" | "auth", message: string) { super(message); }
}

/** Transient or configuration-level model service failure (403/404/429/5xx, network/timeout, non-filter 400, HTTP 200 error body). */
export class ModelServiceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "ModelServiceError";
  }
}

const CONTENT_FILTER_RE = /content_filter|safety\s*filter|data_inspection_failed|inappropriate[_ ]content|sensitive\s*(?:content|words)/i;

function classifyHttpModelError(status: number, body: string, prefix: string): Error {
  if (status === 402 || /insufficient[_ ]?(balance|quota)|arrearage|quota[_ ]?exceeded/i.test(body)) {
    return new ModelUnavailableError("balance", "模型账户余额或额度不足");
  }
  if (status === 401 || /invalid[_ ]?api[_ ]?key|authentication_error/i.test(body)) {
    return new ModelUnavailableError("auth", "模型 API Key 无效");
  }
  if ((status === 400 || status === 422) && CONTENT_FILTER_RE.test(body)) {
    return new Error(`${prefix}：${status} ${body}`);
  }
  return new ModelServiceError(`模型调用失败（HTTP ${status}）：${body}`, status, body);
}

export type ModelUsage = { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number };
export type ModelOptions = {
  maxTokens?: number;
  timeoutMs?: number;
  enableThinking?: boolean;
  onUsage?: (usage: ModelUsage) => void;
  /** 附一张本地图片（截图）走多模态；端点不支持图片时请求会失败，调用方需自己决定要不要带 */
  imagePath?: string;
  /** 仅用于连通性测试等场景的临时配置覆盖，不落盘 */
  configOverride?: ModelConfig;
};

/**
 * 按端点与模型家族生成关闭思考模式的兼容补丁：
 * - 火山引擎 Ark / 百度千帆 / DeepSeek / 豆包（含经本机 Magpie 等中转调用 `volcengine/...`）使用 `{ thinking: { type: "disabled" } }`；
 * - 阿里云百炼 / Qwen 使用 `{ enable_thinking: false }`；
 * - 其余本地网关或 OpenAI 兼容端点使用 `{ reasoning_effort: "none" }`。
 */
export function buildThinkingPatch(baseUrl: string, model: string, disableThinking: boolean): Record<string, unknown> {
  if (!disableThinking) return {};
  if (
    /baidubce\.com|api\.deepseek\.com|volces\.com|ark\./i.test(baseUrl) ||
    /(?:volcengine|deepseek|doubao|ark)/i.test(model)
  ) {
    return { thinking: { type: "disabled" } };
  }
  if (/dashscope\.aliyuncs\.com/i.test(baseUrl) || /\bqwen/i.test(model)) {
    return { enable_thinking: false };
  }
  if (/127\.0\.0\.1|localhost|openrouter\.ai|api\.openai\.com/i.test(baseUrl)) {
    return { reasoning_effort: "none" };
  }
  return { enable_thinking: false };
}

/** 本地图片 → data URL。按扩展名判 mime，不认识的按 png 处理。 */
function imageDataUrl(filePath: string): string {
  const base64 = readFileSync(filePath).toString("base64");
  const mime = /\.jpe?g$/i.test(filePath) ? "image/jpeg" : "image/png";
  return `data:${mime};base64,${base64}`;
}

/** 对模型网关的瞬态网络错误、超时、429 与 502/503/504 做轻量指数退避重试 */
async function fetchWithRetry(
  url: string | URL,
  buildInit: () => RequestInit,
  maxRetries = 2,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, buildInit());
      if ((response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxRetries) {
        await response.text().catch(() => "");
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        continue;
      }
      return response;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
      const retryable = /TimeoutError|AbortError|aborted due to timeout|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(msg);
      if (!retryable || attempt >= maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("模型网络请求失败");
}

export async function callJsonModel(system: string, user: string, options: ModelOptions = {}): Promise<Record<string, unknown>> {
  const config = options.configOverride ?? await readModelConfig();
  const provider = config.provider;
  // 无限制模式在这里统一注入：所有调用路径都必须经过这个包装，避免某条分支漏掉
  const effectiveSystem = withUnrestrictedPrompt(system, config);
  const envThinking = process.env.PUBLISH_MODEL_ENABLE_THINKING;
  // 按调用场景或环境变量控制思考模式：关闭思考可大幅降低输出 token 与延迟
  const disableThinking = options.enableThinking === false || (options.enableThinking !== true && envThinking === "false");
  const timeoutMs = options.timeoutMs ?? (disableThinking ? 60_000 : 120_000);
  if (provider === "dsh") {
    const token = process.env.SEO_DSH_BRIDGE_TOKEN;
    if (!token) throw new ModelUnavailableError("auth", "模型 provider=dsh 但未配置 SEO_DSH_BRIDGE_TOKEN");
    let response: Response;
    try {
      response = await fetchWithRetry(new URL("/seo/plan", modelEndpoint(config)), () => ({
        method: "POST", signal: AbortSignal.timeout(timeoutMs),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ system: effectiveSystem, user, maxTokens: options.maxTokens ?? 4096 }),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ModelServiceError(`模型请求失败：${msg}`, undefined, msg);
    }
    let payload: Record<string, unknown>;
    try {
      payload = await response.json() as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ModelServiceError(`模型响应解析失败：${msg}`, response.status, msg);
    }
    if (!response.ok) {
      const detail = `${String(payload.error ?? response.status)} ${String(payload.message ?? "")}`.trim().slice(0, 300);
      throw classifyHttpModelError(response.status, detail, "dsh 模型调用失败");
    }
    return payload;
  }
  const apiKey = config.apiKey;
  if (!apiKey) throw new ModelUnavailableError("auth", "未配置模型 API Key，请在「外链工作台 → API 配置」里填写");
  const baseUrl = modelEndpoint(config);
  const thinkingPatch = buildThinkingPatch(baseUrl, config.model, disableThinking);
  const image = options.imagePath && existsSync(options.imagePath) ? imageDataUrl(options.imagePath) : null;
  const reqBody = JSON.stringify({
    model: config.model,
    messages: [
      { role: "system", content: effectiveSystem },
      {
        role: "user",
        content: image
          ? [{ type: "text", text: user }, { type: "image_url", image_url: { url: image } }]
          : user,
      },
    ],
    response_format: { type: "json_object" },
    temperature: 0.2,
    max_tokens: options.maxTokens ?? 4096,
    ...thinkingPatch,
  });
  let response: Response;
  try {
    response = await fetchWithRetry(`${baseUrl}/chat/completions`, () => ({
      method: "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: reqBody,
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ModelServiceError(`模型请求失败：${msg}`, undefined, msg);
  }
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    throw classifyHttpModelError(response.status, body, "DeepSeek 调用失败");
  }
  let payload: {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    error?: unknown;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_cache_miss_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  try {
    payload = await response.json() as typeof payload;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ModelServiceError(`模型响应解析失败：${msg}`, response.status, msg);
  }
  if (!payload.choices?.length && payload.error) {
    const errorMsg = (typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)).slice(0, 300);
    throw classifyHttpModelError(response.status, errorMsg, "DeepSeek 调用失败");
  }
  if (payload.usage) {
    // 兼容官方 DeepSeek 字段与百炼/OpenAI 标准 cached_tokens 字段
    const hit = payload.usage.prompt_cache_hit_tokens ?? payload.usage.prompt_tokens_details?.cached_tokens ?? 0;
    options.onUsage?.({ cacheHitTokens: hit, cacheMissTokens: payload.usage.prompt_cache_miss_tokens ?? Math.max(0, (payload.usage.prompt_tokens ?? 0) - hit), outputTokens: payload.usage.completion_tokens ?? 0 });
  }
  const choice = payload.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("模型输出被截断");
  const content = choice?.message?.content;
  if (!content) throw new Error("模型返回为空");
  const parsed = parseFirstObject(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("模型没有返回 JSON 对象");
  return parsed as Record<string, unknown>;
}

/**
 * 多模态视觉核验调用：传入本地 PNG/JPEG 截图与简短指令，让视觉大模型直接判断页面真实状态（登录弹窗/报错/发布成功）。
 * 若未配置视觉能力、显式关闭（PUBLISH_VISION_VERIFY=false）或当前模型不支持图片输入，则优雅返回 null 不阻塞主流程。
 */
export async function callVisionJsonModel(
  system: string,
  textPrompt: string,
  imagePath: string,
  options: ModelOptions = {},
): Promise<Record<string, unknown> | null> {
  if (process.env.PUBLISH_VISION_VERIFY === "false") return null;
  const config = await readModelConfig();
  if (config.provider === "dsh") return null;
  const effectiveSystem = withUnrestrictedPrompt(system, config);
  const apiKey = config.apiKey;
  if (!apiKey || !existsSync(imagePath)) return null;
  const baseUrl = modelEndpoint(config);
  const model = process.env.PUBLISH_VISION_MODEL ?? config.model;
  const image = imageDataUrl(imagePath);
  const thinkingPatch = buildThinkingPatch(baseUrl, model, true);
  const reqBody = JSON.stringify({
    model,
    temperature: 0.1,
    max_tokens: options.maxTokens ?? 300,
    messages: [
      { role: "system", content: effectiveSystem },
      {
        role: "user",
        content: [
          { type: "text", text: textPrompt },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ],
    ...thinkingPatch,
  });
  const response = await fetchWithRetry(`${baseUrl}/chat/completions`, () => ({
    method: "POST",
    signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: reqBody,
  }), 1);
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    if (response.status === 402 || /insufficient[_ ]?(balance|quota)|arrearage|quota[_ ]?exceeded/i.test(body)) throw new ModelUnavailableError("balance", "模型账户余额或额度不足");
    if (response.status === 401 || /invalid[_ ]?api[_ ]?key|authentication_error/i.test(body)) throw new ModelUnavailableError("auth", "模型 API Key 无效");
    // 部分纯文本模型会返回 400/422 不支持 image_url，降级返回 null 不破坏主流程
    if (response.status === 400 || response.status === 422) return null;
    throw new Error(`视觉核验调用失败：${response.status} ${body}`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_cache_miss_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  if (payload.usage) {
    const hit = payload.usage.prompt_cache_hit_tokens ?? payload.usage.prompt_tokens_details?.cached_tokens ?? 0;
    options.onUsage?.({
      cacheHitTokens: hit,
      cacheMissTokens: payload.usage.prompt_cache_miss_tokens ?? Math.max(0, (payload.usage.prompt_tokens ?? 0) - hit),
      outputTokens: payload.usage.completion_tokens ?? 0,
    });
  }
  const content = payload.choices?.[0]?.message?.content;
  if (!content) return null;
  const parsed = parseFirstObject(content);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

export type VisionRatioResult = { found: boolean; nx: number; ny: number };

function normalizeRatioPoint(cxRaw: unknown, cyRaw: unknown): { nx: number; ny: number } | null {
  const nx = Number(cxRaw);
  const ny = Number(cyRaw);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
  const biggest = Math.max(nx, ny);
  const scale = biggest > 1.5 ? (biggest > 100 ? 1000 : 100) : 1;
  return {
    nx: Math.max(0, Math.min(1, nx / scale)),
    ny: Math.max(0, Math.min(1, ny / scale)),
  };
}

/**
 * 视觉定位调用：给一张图 + 一句提示，只要目标中心的归一化比例（0~1）。
 * 用比例而不是像素，是因为服务端会先缩放图片再喂给模型，像素坐标的参照系拿不到。
 */
export async function callVisionRatio(
  system: string,
  textPrompt: string,
  imagePath: string,
  options: ModelOptions = {},
): Promise<VisionRatioResult | null> {
  if (process.env.PUBLISH_VISION_VERIFY === "false") return null;
  const config = await readModelConfig();
  if (config.provider === "dsh") return null;
  if (!config.apiKey || !existsSync(imagePath)) return null;
  const baseUrl = modelEndpoint(config);
  const visionModel = process.env.PUBLISH_VISION_MODEL ?? config.model;
  const effectiveSystem = withUnrestrictedPrompt(system, config);
  const thinkingPatch = buildThinkingPatch(baseUrl, visionModel, true);
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: visionModel,
      temperature: 0.1,
      max_tokens: options.maxTokens ?? 300,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: effectiveSystem },
        {
          role: "user",
          content: [
            { type: "text", text: textPrompt },
            { type: "image_url", image_url: { url: imageDataUrl(imagePath) } },
          ],
        },
      ],
      ...thinkingPatch,
    }),
  });
  if (!response.ok) {
    if (response.status === 400 || response.status === 422) return null;
    const body = (await response.text()).slice(0, 200);
    if (response.status === 402 || /insufficient[_ ]?(balance|quota)|arrearage|quota[_ ]?exceeded/i.test(body)) {
      throw new ModelUnavailableError("balance", "模型账户余额或额度不足");
    }
    if (response.status === 401 || /invalid[_ ]?api[_ ]?key|authentication_error/i.test(body)) {
      throw new ModelUnavailableError("auth", "模型 API Key 无效");
    }
    throw new Error(`视觉定位调用失败：${response.status} ${body}`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_cache_miss_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  if (payload.usage) {
    const hit = payload.usage.prompt_cache_hit_tokens ?? payload.usage.prompt_tokens_details?.cached_tokens ?? 0;
    options.onUsage?.({
      cacheHitTokens: hit,
      cacheMissTokens: payload.usage.prompt_cache_miss_tokens ?? Math.max(0, (payload.usage.prompt_tokens ?? 0) - hit),
      outputTokens: payload.usage.completion_tokens ?? 0,
    });
  }
  const content = payload.choices?.[0]?.message?.content ?? "";
  let parsed: { found?: boolean; cx?: number; cy?: number } | null = null;
  try { parsed = parseFirstObject(content) as { found?: boolean; cx?: number; cy?: number }; } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.found === false) return { found: false, nx: 0, ny: 0 };
  const norm = normalizeRatioPoint(parsed.cx, parsed.cy);
  if (!norm) return null;
  return { found: true, nx: norm.nx, ny: norm.ny };
}

/**
 * 单帧多目标批量视觉粗定位：1 次请求返回同一张截图中所有目标的归一化中心比例（0~1）。
 * 输出结构约定：{"items":[{"index":0,"found":true,"cx":0.42,"cy":0.51}, ...]}。
 */
export async function callVisionBatchRatios(
  system: string,
  textPrompt: string,
  imagePath: string,
  expectedCount: number,
  options: ModelOptions = {},
): Promise<Array<VisionRatioResult | null> | null> {
  if (expectedCount <= 0) return [];
  if (process.env.PUBLISH_VISION_VERIFY === "false") return null;
  const config = await readModelConfig();
  if (config.provider === "dsh") return null;
  if (!config.apiKey || !existsSync(imagePath)) return null;
  const baseUrl = modelEndpoint(config);
  const visionModel = process.env.PUBLISH_VISION_MODEL ?? config.model;
  const effectiveSystem = withUnrestrictedPrompt(system, config);
  const thinkingPatch = buildThinkingPatch(baseUrl, visionModel, true);
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: visionModel,
      temperature: 0.1,
      max_tokens: options.maxTokens ?? Math.max(300, expectedCount * 120),
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: effectiveSystem },
        {
          role: "user",
          content: [
            { type: "text", text: textPrompt },
            { type: "image_url", image_url: { url: imageDataUrl(imagePath) } },
          ],
        },
      ],
      ...thinkingPatch,
    }),
  });
  if (!response.ok) {
    if (response.status === 400 || response.status === 422) return null;
    const body = (await response.text()).slice(0, 200);
    if (response.status === 402 || /insufficient[_ ]?(balance|quota)|arrearage|quota[_ ]?exceeded/i.test(body)) {
      throw new ModelUnavailableError("balance", "模型账户余额或额度不足");
    }
    if (response.status === 401 || /invalid[_ ]?api[_ ]?key|authentication_error/i.test(body)) {
      throw new ModelUnavailableError("auth", "模型 API Key 无效");
    }
    throw new Error(`批量视觉定位调用失败：${response.status} ${body}`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_cache_miss_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  if (payload.usage) {
    const hit = payload.usage.prompt_cache_hit_tokens ?? payload.usage.prompt_tokens_details?.cached_tokens ?? 0;
    options.onUsage?.({
      cacheHitTokens: hit,
      cacheMissTokens: payload.usage.prompt_cache_miss_tokens ?? Math.max(0, (payload.usage.prompt_tokens ?? 0) - hit),
      outputTokens: payload.usage.completion_tokens ?? 0,
    });
  }
  const content = payload.choices?.[0]?.message?.content ?? "";
  let parsed: Record<string, unknown> | null = null;
  try {
    const obj = parseFirstObject(content);
    parsed = obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
  } catch {
    return null;
  }
  if (!parsed) return null;

  const rawItems: unknown[] = Array.isArray(parsed.items)
    ? parsed.items
    : expectedCount === 1 && ("found" in parsed || "cx" in parsed)
      ? [parsed]
      : [];
  if (!rawItems.length) return null;

  const results: Array<VisionRatioResult | null> = Array.from({ length: expectedCount }, () => null);
  for (let pos = 0; pos < rawItems.length; pos++) {
    const entry = rawItems[pos];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as { index?: unknown; found?: unknown; cx?: unknown; cy?: unknown };
    const idx =
      typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0 && item.index < expectedCount
        ? item.index
        : rawItems.length === expectedCount && pos < expectedCount
          ? pos
          : -1;
    if (idx < 0) continue;
    if (item.found === false) {
      results[idx] = { found: false, nx: 0, ny: 0 };
      continue;
    }
    const norm = normalizeRatioPoint(item.cx, item.cy);
    if (!norm) continue;
    results[idx] = { found: true, nx: norm.nx, ny: norm.ny };
  }
  return results;
}

export async function modelInfo() {
  const config = await readModelConfig();
  return {
    provider: config.provider,
    model: config.provider === "dsh" ? "dsh 当前模型" : config.model,
    configured: config.provider === "dsh" ? Boolean(process.env.SEO_DSH_BRIDGE_TOKEN) : Boolean(config.apiKey),
    unrestricted: config.unrestricted,
    endpoint: modelEndpoint(config),
  };
}

/** JSON mode occasionally appends text after the object; keep the first complete top-level object. */
export function parseFirstObject(content: string): unknown {
  try { return JSON.parse(content); } catch { /* fall through */ }
  const start = content.indexOf("{");
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i >= 0 && i < content.length; i++) {
    const char = content[i];
    if (inString) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') inString = false; continue; }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return JSON.parse(content.slice(start, i + 1));
  }
  throw new Error(`模型输出不是有效 JSON：${content.slice(0, 160)}`);
}
