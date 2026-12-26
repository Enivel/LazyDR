import type { TagDimension } from "./types.js";

/**
 * Site tags: pure helpers (normalisation, similarity) and the vocabulary the tagging prompt is built from.
 * The dictionary itself lives in the database (`TagStore`); nothing here fixes the set of tags.
 */

/** Tag dimensions. A dimension says what a tag describes; the tags inside it are open-ended. */
export const TAG_DIMENSIONS: ReadonlyArray<{ key: TagDimension; label: string; hint: string; max: number }> = [
  { key: "site_type", label: "站点类型", hint: "站点本身是什么：AI 工具目录、博客评论、论坛、问答、个人资料页、wiki、书签站、产品发布站……", max: 2 },
  { key: "topic", label: "行业主题", hint: "站点内容所属行业或主题：AI、科技、营销、设计、教育、生活……", max: 3 },
  { key: "language", label: "语言", hint: "站点主要语言，用中文语言名：英语、中文、西班牙语……", max: 1 },
  { key: "region", label: "地区", hint: "站点面向的国家或地区，用中文：美国、中国、德国、全球……", max: 1 },
  { key: "audience", label: "受众", hint: "站点主要读者：开发者、创业者、设计师、中小企业、消费者……", max: 2 },
];
export const DIMENSION_KEYS = TAG_DIMENSIONS.map((dimension) => dimension.key);
export const isDimension = (value: unknown): value is TagDimension => DIMENSION_KEYS.includes(value as TagDimension);

export const MAX_TAG_NAME = 24;
/** The AI may reuse a tag from this confidence, but may only create a new one from the higher bar. */
export const MIN_REUSE_CONFIDENCE = 0.4;
export const MIN_CREATE_CONFIDENCE = 0.6;
/** Two names of one dimension this similar are treated as the same tag. */
export const SIMILARITY_THRESHOLD = 0.82;

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

/** Cleans a display name: width-normalised, single spaces, bounded length. Throws when nothing is left. */
export function cleanTagName(raw: string): string {
  const name = raw.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, MAX_TAG_NAME).trim();
  if (!name || !/[\p{L}\p{N}]/u.test(name)) throw new Error("标签名不能为空");
  return name;
}

function singular(word: string) {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) return word.slice(0, -1);
  return word;
}

/**
 * Canonical comparison key: case, width, spacing, punctuation, English plurals and generic Chinese
 * suffixes ("站"、"网站"、"类") are ignored, so "AI Tools" / "ai-tool" / "ＡＩ  tools" and "论坛" / "论坛站" collide.
 */
export function tagKey(raw: string): string {
  let text = raw.normalize("NFKC").toLowerCase().replace(/&/g, " and ").replace(/[\s\-_/\\·.,;:|()[\]{}'"“”‘’!?+]+/g, " ").trim();
  if (!text) return "";
  text = text.split(" ").filter(Boolean).map(singular).join(" ");
  if (CJK.test(text)) {
    text = text.replace(/\s+/g, "");
    const stripped = text.replace(/(网站|站点|类型|类|站)$/u, "");
    if ([...stripped].length >= 2) text = stripped;
  }
  return text;
}

function grams(key: string): string[] {
  if (CJK.test(key)) {
    const chars = [...key.replace(/\s+/g, "")];
    return chars.length < 2 ? chars : chars.slice(0, -1).map((char, index) => char + chars[index + 1]);
  }
  return key.split(" ").filter(Boolean);
}

/** Dice coefficient over character bigrams (CJK) or word tokens (other scripts), 0..1. */
export function tagSimilarity(a: string, b: string): number {
  const keyA = tagKey(a), keyB = tagKey(b);
  if (!keyA || !keyB) return 0;
  if (keyA === keyB) return 1;
  const left = grams(keyA), right = grams(keyB);
  if (!left.length || !right.length) return 0;
  const counts = new Map<string, number>();
  for (const gram of left) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  let overlap = 0;
  for (const gram of right) {
    const remaining = counts.get(gram) ?? 0;
    if (remaining > 0) { overlap++; counts.set(gram, remaining - 1); }
  }
  return (2 * overlap) / (left.length + right.length);
}

/**
 * Starting vocabulary and known synonyms. Rows are written to the database once; humans and the AI
 * extend it from there, so this is a seed and not an enum.
 */
export const SEED_TAGS: Array<{ dimension: TagDimension; name: string; aliases: string[] }> = [
  { dimension: "site_type", name: "AI 工具目录", aliases: ["AI 工具聚合站", "AI tools directory", "AI 工具导航", "AI 工具站", "AI 导航站"] },
  { dimension: "site_type", name: "网站目录", aliases: ["目录站", "web directory", "site directory", "链接目录", "网址导航"] },
  { dimension: "site_type", name: "博客评论", aliases: ["blog comment", "blog comments", "评论区", "文章评论", "博客评论外链"] },
  { dimension: "site_type", name: "论坛", aliases: ["forum", "forums", "社区论坛", "discussion board", "bbs"] },
  { dimension: "site_type", name: "问答", aliases: ["q&a", "qa", "问答社区", "问答站", "question and answer"] },
  { dimension: "site_type", name: "个人资料页", aliases: ["profile page", "profile", "用户主页", "个人主页", "用户资料页"] },
  { dimension: "site_type", name: "Wiki", aliases: ["维基", "wiki 站"] },
  { dimension: "site_type", name: "书签站", aliases: ["social bookmarking", "bookmark", "bookmarking", "社交书签", "书签"] },
  { dimension: "site_type", name: "产品发布站", aliases: ["product launch", "product hunt 类", "launch platform", "产品展示站"] },
  { dimension: "site_type", name: "新闻媒体", aliases: ["news", "news site", "媒体站", "新闻站"] },
  { dimension: "site_type", name: "企业博客", aliases: ["corporate blog", "company blog", "公司博客"] },
  { dimension: "topic", name: "AI", aliases: ["人工智能", "artificial intelligence", "ai 技术"] },
  { dimension: "topic", name: "科技", aliases: ["technology", "tech", "技术"] },
  { dimension: "topic", name: "营销", aliases: ["marketing", "digital marketing", "数字营销"] },
  { dimension: "topic", name: "SEO", aliases: ["搜索引擎优化", "search engine optimization"] },
  { dimension: "topic", name: "设计", aliases: ["design", "ui design"] },
  { dimension: "topic", name: "创业", aliases: ["startup", "startups", "entrepreneurship", "创业公司"] },
  { dimension: "topic", name: "生活", aliases: ["lifestyle", "life", "生活方式"] },
  { dimension: "topic", name: "开发者工具", aliases: ["developer tools", "dev tools", "developer", "编程", "软件开发"] },
  { dimension: "topic", name: "综合", aliases: ["general", "综合类", "综合站"] },
  { dimension: "language", name: "英语", aliases: ["english", "en", "英文"] },
  { dimension: "language", name: "中文", aliases: ["chinese", "zh", "简体中文", "汉语"] },
  { dimension: "language", name: "西班牙语", aliases: ["spanish", "es", "español"] },
  { dimension: "language", name: "德语", aliases: ["german", "de", "deutsch"] },
  { dimension: "language", name: "法语", aliases: ["french", "fr", "français"] },
  { dimension: "region", name: "全球", aliases: ["global", "worldwide", "international", "国际"] },
  { dimension: "region", name: "美国", aliases: ["usa", "us", "united states", "america"] },
  { dimension: "region", name: "中国", aliases: ["china", "cn"] },
  { dimension: "audience", name: "开发者", aliases: ["developers", "programmers", "程序员"] },
  { dimension: "audience", name: "创业者", aliases: ["founders", "entrepreneurs", "创始人"] },
  { dimension: "audience", name: "营销人员", aliases: ["marketers", "市场人员"] },
  { dimension: "audience", name: "普通消费者", aliases: ["consumers", "general public", "大众", "消费者"] },
];

/** Bump when the prompt or the input changes in a way that should re-tag everything. */
export const TAG_PROMPT_VERSION = 1;
