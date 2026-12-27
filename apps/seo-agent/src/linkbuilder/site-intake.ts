import { z } from "zod";
import { CommunityData } from "./cloud-privacy.js";
import { cloudSync } from "./cloud-sync.js";
import { prescreenQueue } from "./prescreen.js";
import { isClassifierBudgetExhausted, siteIntelligenceQueue } from "./site-classifier.js";
import type { Preparation } from "./site-contributions.js";
import { enrichAndPublishMinedSites } from "./site-miner.js";
import { normalizeHost, type LinkStore } from "./store.js";

const MAX_ROWS = 1000;
const payload = z.union([
  z.object({ urls: z.array(z.string()).min(1).max(MAX_ROWS) }).strict(),
  z.object({ csv: z.string().min(1).max(512_000) }).strict(),
]);
const publicSites = new CommunityData([]);

/** 只取网址列，不接受文件路径，不把 CSV 里的标题、项目名或说明写入共享资料。 */
function csvUrls(text: string) {
  const rows: string[][] = [];
  let row: string[] = [], value = "", quoted = false, closed = false;
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i <= source.length; i++) {
    const ch = source[i] ?? "\n";
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (source[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === "," || ch === "\n") {
      row.push(value.trim());
      if (ch === "\n") {
        if (row.length > 1 || row[0]) rows.push(row);
        row = [];
      }
      value = ""; closed = false;
    } else if (ch === '"' && !value && !closed) quoted = true;
    else if (ch === '"' || (closed && ch.trim())) throw new Error("CSV 引号格式不正确");
    else value += ch;
  }
  if (quoted) throw new Error("CSV 引号未闭合");
  const header = rows[0]?.findIndex(v => /^(?:url|entry_?url|source_?url|网址|入口网址|站点网址|入口地址)$/i.test(v)) ?? -1;
  if (header < 0 && rows.some(r => r.length > 1)) throw new Error("多列 CSV 请用 url 标明入口网址列");
  return rows.slice(header < 0 ? 0 : 1).map(r => r[Math.max(0, header)] ?? "");
}

export function parseSiteImport(input: unknown) {
  const parsed = payload.safeParse(input);
  if (!parsed.success) throw new Error("请传入 urls 数组或 CSV 文本，每批 1 至 1000 行");
  const urls = "csv" in parsed.data ? csvUrls(parsed.data.csv) : parsed.data.urls;
  if (!urls.length || urls.length > MAX_ROWS) throw new Error("请分批提交，每批 1 至 1000 行网址");
  const invalid: Array<{ row: number; reason: "invalid" }> = [];
  const rows: Array<{ row: number; url: string }> = [];
  urls.forEach((raw, i) => {
    const text = raw.trim();
    try {
      if (!text || text.length > 4096 || /[\s\\\u0000-\u001F]/.test(text) ||
        (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:\/\//i.test(text))) throw new Error();
      const { host, url } = normalizeHost(text);
      if (!publicSites.publicHost(host) || new URL(url).port) throw new Error();
      rows.push({ row: i + 1, url });
    } catch { invalid.push({ row: i + 1, reason: "invalid" }); }
  });
  return { rows, invalid };
}

export function sitePreparation(skip = false): Preparation {
  if (skip) return "incomplete";
  return process.env.GEMINI_API_KEY && process.env.SITE_CLASSIFIER_DISABLED !== "true" ? "classify" : "prescreen";
}

export function importLocalSites(store: LinkStore, input: unknown) {
  const { rows, invalid } = parseSiteImport(input);
  const mode = sitePreparation();
  const { hosts, skipped } = store.importSites(rows, mode);
  const budgetExhausted = mode === "classify" && isClassifierBudgetExhausted(store);
  const queued = !hosts.length || budgetExhausted ? 0 : mode === "classify"
    ? siteIntelligenceQueue.enqueue(store, hosts) : prescreenQueue.enqueue(store, hosts);
  const duplicates = skipped.filter(r => r.reason === "duplicate").length;
  return {
    total: rows.length + invalid.length, added: hosts.length, hosts, duplicates, invalid: invalid.length,
    blacklisted: skipped.length - duplicates, skipped: [...skipped, ...invalid].sort((a,b) => a.row - b.row),
    queued, mode, budgetExhausted, sharing: cloudSync.canContribute,
    processingDisabled: mode === "prescreen" && process.env.PUBLISH_PRESCREEN_DISABLED === "true",
  };
}

/** 只恢复已登记的本地加工任务，不回扫旧库，不启动发布。 */
export function resumeSiteIntake(store: LinkStore) {
  const remaining = (phase: "prescreen" | "classify") => store.contributions.pending(phase).filter(host => {
    const site = store.getSite(host);
    if (site?.status === "unexplored" && (phase !== "classify" || !site.attributes.linkPlacement)) return true;
    // 关机前已完成识别或由用户确认状态，避免重复识别或无限等待。
    store.contributions.finish(host);
    return false;
  });
  const screen = remaining("prescreen");
  const classify = remaining("classify");
  if (classify.length) {
    if (sitePreparation() === "classify") siteIntelligenceQueue.enqueue(store, classify);
    else screen.push(...classify);
  }
  if (screen.length) prescreenQueue.enqueue(store, screen);
  const mined = store.contributions.pending("mine");
  if (mined.length) void enrichAndPublishMinedSites(store, mined, { publishToCloud: true })
    .catch(() => { for (const host of mined) store.contributions.finish(host, "本地加工中断，等待重新预筛"); });
}
