import { z } from "zod";
import { cloudSync } from "./cloud-sync.js";
import { callJsonModel, type ModelUsage } from "./model.js";
import type { LinkStore } from "./store.js";
import type { TaggingInput } from "./tag-store.js";
import { MAX_TAG_NAME, TAG_DIMENSIONS } from "./tags.js";

type Model = typeof callJsonModel;

/** Stable instructions come first so the model API can cache the identical prefix across batches. */
export const TAGGING_SYSTEM = `你是外链站点的分类员。给每个站点打标签，帮助运营按类型、主题、语言、地区筛选站点。输出 JSON：{"sites":[{"host":"...","tags":[{"dimension":"site_type","name":"论坛","confidence":0.9}]}]}。
维度（dimension）只能是下列之一，括号内是每个站点该维度最多的标签数：
${TAG_DIMENSIONS.map((dimension) => `- ${dimension.key}（≤${dimension.max}）：${dimension.hint}`).join("\n")}
规则：
1. 先看 vocabulary（已有标签）。已有标签合适就必须原样复用它的名字，不要换说法。
2. 同义词、大小写、单复数、中英文说法不同，都算同一个标签，用 vocabulary 里已有的那个。
3. 只有 vocabulary 里确实没有合适的才新建；新建标签用简体中文，${MAX_TAG_NAME} 字以内，名称是泛化的类别（例如「宠物」「房产」），不要写成站点名、域名或一句话。
4. 信息不足以判断的维度就不要给标签，不要猜；confidence 是 0 到 1 的把握程度。
5. 每个站点必须原样返回 host；只输出 JSON。`;

const outputSchema = z.object({
  sites: z.array(z.object({
    host: z.string(),
    tags: z.array(z.object({
      dimension: z.string(), name: z.string(), confidence: z.coerce.number().optional().catch(undefined),
    }).catch({ dimension: "", name: "" })).catch([]),
  })),
});

export type TagRunResult = { tagged: number; created: number; dropped: number; skipped: number; failed: string[]; usage: ModelUsage };
const emptyUsage = (): ModelUsage => ({ cacheHitTokens: 0, cacheMissTokens: 0, outputTokens: 0 });

/** Compact per-site line for the prompt: only what is needed to classify, nothing the model already knows. */
function describeSite(input: TaggingInput, sample?: string) {
  return {
    host: input.host,
    ...(input.title ? { title: input.title } : {}),
    ...(input.linkType ? { linkType: input.linkType } : {}),
    ...(input.language ? { language: input.language } : {}),
    ...(input.placement ? { placement: input.placement } : {}),
    ...(input.note ? { note: input.note } : {}),
    ...(sample ? { pageSample: sample.replace(/\s+/g, " ").trim().slice(0, 300) } : {}),
  };
}

/**
 * Tags a batch of sites with one model call. The hash is stored with the result, so a site whose input did not
 * change since is skipped later. `samples` (e.g. text of the explored page) improve the answer but are not hashed:
 * later batch runs must see the same hash as the exploration run.
 */
export async function tagSites(
  store: LinkStore,
  hosts: string[],
  options: { model?: Model; samples?: Record<string, string>; force?: boolean; syncCloud?: boolean } = {},
): Promise<TagRunResult> {
  const result: TagRunResult = { tagged: 0, created: 0, dropped: 0, skipped: 0, failed: [], usage: emptyUsage() };
  const inputs = hosts.flatMap((host) => { const input = store.tags.taggingInput(host); return input ? [input] : []; });
  const todo = options.force
    ? inputs
    : inputs.filter((input) => store.tags.pendingHosts({ hosts: [input.host] }).length);
  result.skipped = hosts.length - todo.length;
  if (!todo.length) return result;
  const raw = await (options.model ?? callJsonModel)(TAGGING_SYSTEM, JSON.stringify({
    vocabulary: store.tags.vocabulary(),
    sites: todo.map((input) => describeSite(input, options.samples?.[input.host])),
  }), {
    maxTokens: Math.min(6000, Math.max(1500, 300 + todo.length * 220)), timeoutMs: 90_000, enableThinking: false,
    onUsage: (usage) => {
      store.recordUsage(null, usage);
      result.usage = { cacheHitTokens: usage.cacheHitTokens, cacheMissTokens: usage.cacheMissTokens, outputTokens: usage.outputTokens };
    },
  });
  const parsed = outputSchema.parse(raw);
  const byHost = new Map(parsed.sites.map((entry) => [entry.host.trim().toLowerCase().replace(/^www\./, ""), entry.tags]));
  const syncedTags: Array<{ host: string; dimension: string; name: string; confidence: number | null }> = [];
  store.tags.transaction(() => {
    for (const input of todo) {
      const proposals = byHost.get(input.host);
      if (!proposals) { result.failed.push(input.host); continue; }
      const applied = store.tags.applyAiTags(input.host, proposals, store.tags.inputHash(input));
      for (const item of applied.tags) {
        syncedTags.push({ host: input.host, dimension: item.tag.dimension, name: item.tag.name, confidence: item.tag.confidence });
      }
      result.tagged++;
      result.created += applied.created;
      result.dropped += applied.dropped;
    }
  });
  if (options.syncCloud !== false) {
    for (const item of syncedTags) {
      cloudSync.pushSiteTag(item.host, item.dimension, item.name, "ai", item.confidence);
    }
  }
  return result;
}

/** Tagging after an exploration/publish job. Never throws: a tagging failure must not fail the job. */
export async function tagAfterJob(store: LinkStore, host: string, sample: string | undefined, model?: Model) {
  try {
    const result = await tagSites(store, [host], { model, samples: sample ? { [host]: sample } : undefined });
    if (result.tagged) {
      const tags = store.tags.siteTags(host).map((tag) => tag.name).join("、");
      return tags ? `已为站点打标签：${tags}` : null;
    }
    return null;
  } catch (error) {
    return `自动打标签失败（不影响探索结果）：${error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error)}`;
  }
}

export type BackfillStatus = {
  running: boolean;
  total: number;
  processed: number;
  tagged: number;
  skipped: number;
  created: number;
  failed: number;
  batchSize: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  tokens: number;
};

/**
 * Background tagging of existing sites. Cost controls: only sites that were never tagged or whose input changed
 * (unless `force`), small batches with a short, shared vocabulary, a hard cap per run and a stop button.
 */
export class TagBackfill {
  private state: BackfillStatus = { running: false, total: 0, processed: 0, tagged: 0, skipped: 0, created: 0, failed: 0, batchSize: 0, startedAt: null, finishedAt: null, error: null, tokens: 0 };
  private stopRequested = false;
  constructor(private readonly store: LinkStore, private readonly model?: Model) {}

  status(): BackfillStatus { return { ...this.state }; }
  /** What a run would do right now, for the confirmation dialog. */
  estimate(options: { hosts?: string[]; force?: boolean; limit?: number; batchSize?: number } = {}) {
    const pending = this.store.tags.pendingHosts({ hosts: options.hosts, force: options.force });
    const count = options.limit ? Math.min(pending.length, options.limit) : pending.length;
    const batchSize = this.batchSize(options.batchSize);
    const batches = Math.ceil(count / batchSize);
    // ~700 tokens of fixed prompt per call plus ~90 per site in, ~60 per site out.
    return { pending: pending.length, willProcess: count, batchSize, batches, approxTokens: batches * 700 + count * 150 };
  }
  private batchSize(value?: number) { return Math.max(1, Math.min(25, Math.floor(value ?? Number(process.env.TAG_BATCH_SIZE ?? 12)))); }

  start(options: { hosts?: string[]; force?: boolean; limit?: number; batchSize?: number } = {}): BackfillStatus {
    if (this.state.running) throw new Error("补打标签正在进行中");
    const pending = this.store.tags.pendingHosts({ hosts: options.hosts, force: options.force });
    const hosts = options.limit ? pending.slice(0, options.limit) : pending;
    const batchSize = this.batchSize(options.batchSize);
    this.stopRequested = false;
    this.state = { running: true, total: hosts.length, processed: 0, tagged: 0, skipped: 0, created: 0, failed: 0, batchSize, startedAt: new Date().toISOString(), finishedAt: null, error: null, tokens: 0 };
    void this.run(hosts, batchSize, Boolean(options.force));
    return this.status();
  }
  stop() { this.stopRequested = true; return this.status(); }

  /** Resolves when the current run is done; used by tests. */
  async idle() { while (this.state.running) await new Promise((resolve) => setTimeout(resolve, 5)); }

  private async run(hosts: string[], batchSize: number, force: boolean) {
    let consecutiveErrors = 0;
    try {
      for (let index = 0; index < hosts.length && !this.stopRequested; index += batchSize) {
        const batch = hosts.slice(index, index + batchSize);
        try {
          // One retry absorbs a dropped connection without doubling the cost of real failures.
          const result = await tagSites(this.store, batch, { model: this.model, force }).catch(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            return tagSites(this.store, batch, { model: this.model, force });
          });
          consecutiveErrors = 0;
          this.state.tagged += result.tagged;
          this.state.skipped += result.skipped;
          this.state.created += result.created;
          this.state.failed += result.failed.length;
          this.state.tokens += result.usage.cacheHitTokens + result.usage.cacheMissTokens + result.usage.outputTokens;
        } catch (error) {
          this.state.failed += batch.length;
          this.state.error = error instanceof Error ? error.message.split("\n")[0].slice(0, 300) : String(error);
          consecutiveErrors++;
        }
        this.state.processed += batch.length;
        // A broken key or provider outage would otherwise burn through the whole list with failures.
        if (consecutiveErrors >= 3) break;
      }
    } finally {
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
    }
  }
}
