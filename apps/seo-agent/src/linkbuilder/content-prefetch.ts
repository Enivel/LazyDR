import { generateReplayContent } from "./agent.js";
import { callJsonModel, ModelServiceError, ModelUnavailableError } from "./model.js";
import { proxyFetch } from "./proxy-fetch.js";
import type { RecipeStep } from "./replay.js";
import type { LinkStore } from "./store.js";
import type { Job, PrefetchedReplayPayload } from "./types.js";

const PAGE_SUMMARY_CACHE_TTL_MS = 30 * 60_000;
const MAX_HTML_SNIPPET_BYTES = 120_000;

type CachedPageSummary = {
  title: string;
  text: string;
  at: number;
};

const PROBE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
};

function stripHtmlSummary(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (titleMatch?.[1] ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  const text = html
    .replace(/<(script|style|noscript|svg|header|footer|nav)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1800);
  return { title, text };
}

async function fetchPageSummary(url: string, timeoutMs = 6000): Promise<{ title: string; text: string } | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await proxyFetch(url, { headers: PROBE_HEADERS, redirect: "follow", signal: ac.signal });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct && !ct.includes("html") && !ct.includes("text/plain")) return null;
    if (!res.body) return stripHtmlSummary((await res.text()).slice(0, MAX_HTML_SNIPPET_BYTES));
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < MAX_HTML_SNIPPET_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remain = MAX_HTML_SNIPPET_BYTES - total;
        chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value);
        total += Math.min(value.byteLength, remain);
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
    const html = Buffer.concat(chunks).toString("utf8");
    return stripHtmlSummary(html);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type ContentPrefetchDeps = {
  model?: typeof callJsonModel;
  fetchSummary?: (url: string) => Promise<{ title: string; text: string } | null>;
  concurrency?: number;
  retryDelayMs?: number;
};

// 模型报错常带请求正文、地址或凭据。日志与健康接口只使用固定分类和数字状态码。
function prefetchFailure(err: unknown) {
  if (err instanceof ModelUnavailableError) return err.reason === "balance" ? "模型余额不足" : "模型认证失败";
  if (err instanceof ModelServiceError && Number.isInteger(err.status) && err.status! >= 400 && err.status! <= 599) return `模型服务 HTTP ${err.status}`;
  const message = err instanceof Error ? err.message : "";
  if (/timeout|timed out|超时/i.test(message)) return "模型请求超时";
  if (/empty reply|empty response|空回复|空响应|空内容/i.test(message)) return "模型返回空内容";
  if (/JSON|格式|解析/i.test(message)) return "模型返回格式无效";
  if (/network|fetch failed|ECONN|ENOTFOUND|网络/i.test(message)) return "网络连接失败";
  return err instanceof ModelServiceError ? "模型服务异常" : "预生成处理异常";
}

type PrefetchDiagnostic = {
  at: string;
  jobId: string;
  attempt: number;
  outcome: "retry" | "fallback" | "paused";
  reason: string;
};

export type ContentPrefetchStats = {
  enabled: boolean;
  concurrency: number;
  inFlight: number;
  generated: number;
  retried: number;
  failed: number;
  lastIssue: PrefetchDiagnostic | null;
};

/**
 * 后台异步正文预生成池：
 * 盯住队列中命中有活跃配方（lb_recipes）或纯 HTTP 模板（lb_http_templates）的 queued publish 任务，
 * 在浏览器打开前并发预生成正文并内置 502/空回复自动重试，让执行线程拿到任务时 0ms 等待大模型。
 */
export class ContentPrefetcher {
  private readonly inFlight = new Set<string>();
  private readonly failedUntil = new Map<string, number>();
  private readonly pageCache = new Map<string, CachedPageSummary>();
  private generated = 0;
  private retried = 0;
  private failed = 0;
  private lastIssue: PrefetchDiagnostic | null = null;
  private pausedByModelErrorUntil = 0;

  constructor(private readonly deps: ContentPrefetchDeps = {}) {}

  get enabled(): boolean {
    return process.env.PUBLISH_CONTENT_PREFETCH !== "false";
  }

  get concurrency(): number {
    if (this.deps.concurrency) return Math.max(1, Math.min(32, this.deps.concurrency));
    return Math.max(1, Math.min(32, Number(process.env.PUBLISH_PREFETCH_CONCURRENCY ?? 16)));
  }

  stats(): ContentPrefetchStats {
    return {
      enabled: this.enabled,
      concurrency: this.concurrency,
      inFlight: this.inFlight.size,
      generated: this.generated,
      retried: this.retried,
      failed: this.failed,
      lastIssue: this.lastIssue,
    };
  }

  private diagnose(store: LinkStore, job: Job, error: unknown, attempt: number, outcome: PrefetchDiagnostic["outcome"]) {
    const reason = prefetchFailure(error);
    this.lastIssue = { at: new Date().toISOString(), jobId: job.id, attempt, outcome, reason };
    const next = outcome === "retry" ? "将重试" : outcome === "paused" ? "预生成暂停 60 秒" : "执行阶段仍可现场生成";
    const message = `后台正文预生成第 ${attempt} 次失败（${reason}），${next}`;
    console.warn(`[prefetch] job=${job.id} ${message}`);
    try { store.addEvent(job.id, message, "warn"); } catch { /* 关闭期间不让诊断打断退出。 */ }
  }

  /** 扫描队列并补满预生成并发槽位（非阻塞，立即返回本次派发数）。 */
  kick(store: LinkStore): number {
    if (!this.enabled) return 0;
    if (Date.now() < this.pausedByModelErrorUntil) return 0;
    const avail = this.concurrency - this.inFlight.size;
    if (avail <= 0) return 0;

    const candidates = store.listPrefetchCandidates(avail * 2);
    const nowMs = Date.now();
    let launched = 0;
    for (const job of candidates) {
      if (launched >= avail) break;
      if (this.inFlight.has(job.id)) continue;
      const retryAfter = this.failedUntil.get(job.id) ?? 0;
      if (retryAfter > nowMs) continue;
      this.inFlight.add(job.id);
      launched += 1;
      void this.prefetchOne(store, job).catch(error => {
        this.failed++;
        this.failedUntil.set(job.id, Date.now() + 2 * 60_000);
        this.diagnose(store, job, error, 1, "fallback");
      }).finally(() => {
        this.inFlight.delete(job.id);
      });
    }
    return launched;
  }

  /** 等待当前所有在飞预生成完成（测试/优雅退出用）。 */
  async drain(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  private async getPageContext(url: string, fallbackTitle: string, needsPageText: boolean) {
    if (!needsPageText || !/^https?:\/\//i.test(url)) {
      return { url, title: fallbackTitle, text: fallbackTitle };
    }
    const cached = this.pageCache.get(url);
    if (cached && Date.now() - cached.at < PAGE_SUMMARY_CACHE_TTL_MS) {
      return { url, title: cached.title || fallbackTitle, text: cached.text || fallbackTitle };
    }
    const fetcher = this.deps.fetchSummary ?? ((u: string) => fetchPageSummary(u, 3000));
    const fetched = await fetcher(url).catch(() => null);
    if (fetched) {
      this.pageCache.set(url, { title: fetched.title, text: fetched.text, at: Date.now() });
      if (this.pageCache.size > 500) {
        const oldestKey = this.pageCache.keys().next().value;
        if (oldestKey) this.pageCache.delete(oldestKey);
      }
      return { url, title: fetched.title || fallbackTitle, text: fetched.text || fallbackTitle };
    }
    return { url, title: fallbackTitle, text: fallbackTitle };
  }

  private async prefetchOne(store: LinkStore, job: Job): Promise<void> {
    const site = store.getSite(job.sourceHost);
    const project = store.getJobProject(job.id);
    if (!site || !project) {
      this.failedUntil.set(job.id, Date.now() + 10 * 60_000);
      return;
    }
    const recipe = store.getRecipe(site.sourceHost);
    const httpTpl = store.getHttpTemplate(site.sourceHost);
    let steps: RecipeStep[] = [];
    let recipeId: number | null = null;
    let startUrl = job.entryUrl || site.entryUrl;

    if (recipe && recipe.steps.some((s) => s.contentKey)) {
      steps = recipe.steps;
      recipeId = recipe.id;
      startUrl = recipe.startUrl || startUrl;
    } else if (httpTpl && Object.values(httpTpl.fieldMap).includes("content")) {
      recipeId = null;
      startUrl = httpTpl.pageUrl || startUrl;
      steps = [
        {
          op: "type",
          target: { tag: "textarea", name: "Comment / Description", nth: 0 },
          slot: "content",
          contentKey: "c1",
          format: httpTpl.contentFormat,
        },
      ];
    } else {
      this.failedUntil.set(job.id, Date.now() + 10 * 60_000);
      return;
    }

    const needsPageText = Boolean(site.linkType && /评论|留言|论坛|博客|comment|forum/i.test(site.linkType));
    const pageCtx = await this.getPageContext(startUrl, site.title || site.sourceHost, needsPageText);
    const boostLinks = needsPageText ? store.pickBoostLinks(project.id, site.sourceHost, 3) : [];
    const model = this.deps.model ?? callJsonModel;
    const baseDelay = this.deps.retryDelayMs ?? 500;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      // 每次重试前确认任务仍在排队，已被认领则立即放弃避免白费 token
      if (store.getJob(job.id)?.status !== "queued") return;
      try {
        const texts = await generateReplayContent(
          model,
          project,
          { steps },
          pageCtx,
          site.linkType,
          (usage) => store.recordUsage(job.id, usage),
          boostLinks,
        );
        const payload: PrefetchedReplayPayload = {
          recipeId,
          targetLandingUrl: project.landingPageUrl,
          generatedAt: new Date().toISOString(),
          entries: [...texts.values()],
        };
        if (store.savePrefetchedTexts(job.id, payload)) {
          this.generated += 1;
        }
        return;
      } catch (err) {
        if (err instanceof ModelUnavailableError) {
          this.pausedByModelErrorUntil = Date.now() + 60_000;
          this.diagnose(store, job, err, attempt + 1, "paused");
          return;
        }
        lastErr = err;
        if (attempt < 2) {
          this.retried += 1;
          this.diagnose(store, job, err, attempt + 1, "retry");
          await new Promise((r) => setTimeout(r, baseDelay * (attempt + 1)));
        }
      }
    }
    this.failed += 1;
    this.failedUntil.set(job.id, Date.now() + 2 * 60_000);
    if (lastErr instanceof ModelServiceError) {
      this.pausedByModelErrorUntil = Date.now() + 60_000;
    }
    this.diagnose(store, job, lastErr, 3, "fallback");
  }
}

export const contentPrefetcher = new ContentPrefetcher();
