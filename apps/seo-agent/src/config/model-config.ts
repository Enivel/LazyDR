import "./env.js";
import { getSeoDatabase } from "../db/seo-database.js";
import { UNRESTRICTED_CAPTCHA_PROMPT } from "./unrestricted-prompt.js";

/**
 * 模型 API 配置：界面可改，落库持久化，环境变量只作默认值。
 *
 * 之所以要这一层：以前只有 DEEPSEEK_BASE_URL / DEEPSEEK_API_KEY / PUBLISH_MODEL 三个环境变量，
 * 换端点等于改文件重启。现在把「端点 + 凭据 + 模型 + 无限制模式」收成一条可运行期修改的配置，
 * 无限制模式打开时给系统提示词前面接一段「先自己解决验证码」的指令。
 */

export type ModelProvider = "openai" | "dsh";

export type ModelConfig = {
  /** openai = 任何 OpenAI 兼容端点（本机桥、magpie、官方）；dsh = 走 dsh 插件桥 /seo/plan */
  provider: ModelProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 无限制模式：注入过验证码提示词，并放开「遇到验证码就交人」的默认倾向 */
  unrestricted: boolean;
};

export type PublicModelConfig = Omit<ModelConfig, "apiKey"> & {
  apiKeySet: boolean;
  apiKeyMasked: string;
  /** 当前实际调用的地址 */
  endpoint: string;
  /** 无限制模式下真正会拼到系统提示词前面的那段 */
  promptPreview: string;
};

const META_KEY = "model.config";

function envDefaults(): ModelConfig {
  return {
    provider: process.env.PUBLISH_MODEL_PROVIDER === "dsh" ? "dsh" : "openai",
    baseUrl: (process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, ""),
    apiKey: process.env.DEEPSEEK_API_KEY ?? "",
    model: process.env.PUBLISH_MODEL ?? "deepseek-chat",
    unrestricted: process.env.PUBLISH_UNRESTRICTED === "true",
  };
}

let cached: ModelConfig | null = null;
let loading: Promise<ModelConfig> | null = null;

function sanitize(input: Partial<ModelConfig>, base: ModelConfig): ModelConfig {
  const baseUrl = String(input.baseUrl ?? base.baseUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new Error("接口地址必须是 http(s) 完整 URL");
  const model = String(input.model ?? base.model).trim();
  if (!model) throw new Error("模型名称不能为空");
  return {
    provider: input.provider === "dsh" ? "dsh" : "openai",
    baseUrl,
    apiKey: typeof input.apiKey === "string" ? input.apiKey.trim() : base.apiKey,
    model,
    unrestricted: Boolean(input.unrestricted ?? base.unrestricted),
  };
}

/** 同步读缓存：健康检查这类每 4 秒轮询的路径不能用 await 打数据库。 */
export function peekModelConfig(): ModelConfig {
  return cached ?? envDefaults();
}

export async function readModelConfig(): Promise<ModelConfig> {
  if (cached) return cached;
  loading ??= (async () => {
    const base = envDefaults();
    try {
      const raw = (await getSeoDatabase()).links.getMeta(META_KEY);
      const saved = raw ? (JSON.parse(raw) as Partial<ModelConfig>) : null;
      cached = saved && typeof saved === "object" ? sanitize(saved, base) : base;
    } catch {
      // 库还没就绪或存档损坏时退回环境变量，不阻塞模型调用
      cached = base;
    }
    return cached;
  })();
  return loading;
}

export async function saveModelConfig(patch: Partial<ModelConfig>): Promise<ModelConfig> {
  const base = await readModelConfig();
  const next = sanitize({ ...base, ...patch }, base);
  (await getSeoDatabase()).links.setMeta(META_KEY, JSON.stringify(next));
  cached = next;
  return next;
}

export function resetModelConfigCache() {
  cached = null;
  loading = null;
}

export function modelEndpoint(config: ModelConfig): string {
  if (config.provider === "dsh") return (process.env.SEO_DSH_URL ?? "http://127.0.0.1:3081").replace(/\/+$/, "");
  return config.baseUrl;
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) return "";
  if (apiKey.length <= 10) return "已设置";
  return `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}`;
}

/** 无限制模式下要拼到系统提示词最前面的那段；关闭时为空字符串。 */
export function unrestrictedPreamble(config: ModelConfig): string {
  return config.unrestricted ? UNRESTRICTED_CAPTCHA_PROMPT : "";
}

/** 把配置拼进系统提示词。所有模型调用都必须经过这里，避免某条路径漏掉注入。 */
export function withUnrestrictedPrompt(system: string, config: ModelConfig): string {
  const preamble = unrestrictedPreamble(config);
  return preamble ? `${preamble}\n\n${system}` : system;
}

export function publicModelConfig(config: ModelConfig): PublicModelConfig {
  return {
    provider: config.provider,
    baseUrl: config.baseUrl,
    model: config.model,
    unrestricted: config.unrestricted,
    apiKeySet: Boolean(config.apiKey),
    apiKeyMasked: maskApiKey(config.apiKey),
    endpoint: modelEndpoint(config),
    promptPreview: unrestrictedPreamble(config),
  };
}