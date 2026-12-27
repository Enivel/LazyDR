import { parse } from "tldts";
import { z } from "zod";
import { PublicNotes } from "./public-notes.js";
import { composeContent, type RecipeStep } from "./recipe-fields.js";
import { BLOCK_CODES, SITE_STATUSES, type Project } from "./types.js";

export type CloudMinerReferrerInput = {
  referrerHost: string;
  sourceUrl: string;
  sourceTitle?: string | null;
  authorityScore?: number | null;
  linkRel?: string | null;
  lang?: string | null;
};

export type CloudEnrichedSitePayload = {
  sourceHost: string;
  entryUrl: string;
  title?: string | null;
  linkType?: string | null;
  status: string;
  blockCode?: string | null;
  blockReason?: string | null;
  attributes?: Record<string, unknown>;
  exploredAt?: string | null;
  tags: Array<{ dimension: string; name: string; source: "ai" | "manual"; confidence: number | null }>;
  httpTemplate?: {
    kind: string;
    status: string;
    pageUrl: string;
    endpointUrl: string;
    method: string;
    payloadFormat: string;
    fieldMap: Record<string, unknown>;
    staticFields: Record<string, unknown>;
    hiddenFieldNames: string[];
    successHints: string[];
    contentFormat: string;
  } | null;
};

// 客户端导出和 Worker 公共下载均使用这一组列，不依赖浏览器或本机数据库。
type SharedRows = Record<
  "dimensions" | "tags" | "aliases" | "blacklist" | "sites" | "siteTags" | "playbooks" | "recipes" | "httpTemplates",
  Record<string, unknown>[]
>;

const attributes = z.object({
  auth: z.enum(["none", "google", "email_password", "other", "unknown"]).optional(),
  emailVerification: z.boolean().optional(),
  moderation: z.enum(["none", "pre_moderated", "unknown"]).optional(),
  linkRel: z.enum(["dofollow", "nofollow", "ugc", "sponsored", "unknown"]).optional(),
  paid: z.boolean().optional(),
  captcha: z.enum(["none", "auto", "manual", "unknown"]).optional(),
  reciprocal: z.boolean().optional(),
  authorityScore: z.number().optional(), organicTraffic: z.number().optional(),
  organicKeywords: z.number().optional(), backlinksCount: z.number().optional(), spamScore: z.number().optional(),
  metricsProvider: z.literal("dataforseo").optional(),
  metricsDatabase: z.string().regex(/^[a-z]{2}$/i).optional(),
  metricsUpdatedAt: z.iso.datetime().optional(), spamScoreUpdatedAt: z.iso.datetime().optional(),
  metricsFlags: z.array(z.enum(["high_as_low_organic_traffic", "possible_zombie_or_penalized", "high_spam_score", "spam_farm_page"])).optional(),
});
const target = z.object({
  tag: z.string().regex(/^[a-z][a-z0-9-]*$/i), type: z.string().optional(), role: z.string().optional(),
  name: z.string(), placeholder: z.string().optional(), fieldKey: z.string().optional(), nth: z.number().int().nonnegative(),
});
// 不复制原始步骤对象。example、输入值及将来新增的字段不能默认变成公共数据。
const stepShape = z.object({
  op: z.enum(["click", "type", "paste_link", "fill_password", "check_email", "select", "check", "upload_image", "press", "scroll", "wait", "navigate", "google_login"]),
  target: target.optional(), submit: z.boolean().optional(), optional: z.boolean().optional(),
  slot: z.enum(["email", "displayName", "contactEmail", "landingUrl", "projectName", "username", "content", "dynamic"]).optional(),
  contentKey: z.string().regex(/^c\d+$/).optional(),
  format: z.enum(["anchor", "html", "bbcode", "markdown", "plain"]).optional(),
  checked: z.boolean().optional(), imageKind: z.enum(["logo", "screenshot", "auto"]).optional(),
  imageIndex: z.number().int().nonnegative().optional(),
  key: z.enum(["Enter", "Tab", "Escape", "Space", "ArrowDown", "ArrowUp", "Backspace"]).optional(),
  direction: z.enum(["down", "up", "bottom", "top"]).optional(), seconds: z.number().optional(),
});
const format = z.enum(["html", "bbcode", "markdown", "plain"]);
const templateShape = z.object({
  kind: z.enum(["wp_comment", "html_form", "captured_api"]), status: z.enum(["active", "disabled"]),
  method: z.enum(["POST", "PUT", "PATCH"]), payloadFormat: z.enum(["form", "json", "multipart"]),
  contentFormat: format,
  fieldMap: z.record(z.string(), z.enum(["email", "displayName", "contactEmail", "landingUrl", "projectName", "username", "content", "title"])),
  hiddenFieldNames: z.array(z.string()),
});

type SiteInput = Omit<CloudEnrichedSitePayload, "tags" | "httpTemplate">;
const domain = (host: string) => parse(host, { allowPrivateDomains: true });
const dimensions = new Set(["site_type", "topic", "language", "region", "audience"]);
const meaningful = (v: unknown): v is string => typeof v === "string" && /[\p{L}\p{N}]/u.test(v)
  && !/^(?:未知|待定|未分类|unknown|n\/?a|null|undefined)$/i.test(v.trim());
const safeLabel = /^[\p{L}\p{N}_ /+&(),.\[\]:-]{1,80}$/u;

/** 复用回放原来的 example 接口。只用统计值和固定槽位重建样例，绝不拼接原文。 */
function publicExample(raw: string, step: RecipeStep) {
  const format = step.format ?? "plain";
  const template = format === "anchor" ? "{content} {anchorText} → {landingUrl}"
    : format === "plain" && !/https?:\/\/|\{landingUrl\}/i.test(raw) ? "{content}"
    : composeContent(format, "{content}", "{anchorText}", "{landingUrl}");
  // 管理员迁移已经同步过的公共样例时，不要把说明文字也计入正文长度。
  const previous = /^约(\d{1,3})字符，(\d{1,2})段，(\d{1,2})句/.exec(raw);
  const body = raw.slice(0, 600).replace(/<[^>]*>|\[\/?url[^\]]*\]|https?:\/\/\S+/gi, "").trim();
  const length = Math.min(600, previous ? Number(previous[1]) : Math.max(10, Math.round(body.length / 10) * 10));
  const paragraphs = Math.min(99, previous ? Number(previous[2]) : body.split(/\n+/).filter(Boolean).length || 1);
  const sentences = Math.min(99, previous ? Number(previous[3]) : body.match(/[.!?。！？]+/g)?.length || 1);
  return "约" + length + "字符，" + paragraphs + "段，" + sentences + "句 " + template;
}

export class CommunityData {
  readonly notes: PublicNotes;
  private readonly privateDomains = new Set<string>();

  constructor(projects: Project[], submittedValues: unknown[] = []) {
    this.notes = new PublicNotes(projects, submittedValues);
    for (const project of projects) {
      const goal = project.assets?.campaignGoal as { targetUrl?: unknown } | undefined;
      for (const url of [project.landingPageUrl, project.imageUrl, goal?.targetUrl]) {
        if (typeof url !== "string" || !url) continue;
        const root = domain(url).domain;
        if (root) this.privateDomains.add(root);
      }
    }
  }

  publicHost(host: string) {
    if (!/^[a-z0-9.-]+$/i.test(host)) return false;
    const { domain: root, isIcann, isPrivate, subdomain, domainWithoutSuffix } = domain(host);
    if (!root || !(isIcann || isPrivate) || this.privateDomains.has(root)) return false;
    // 用户发布在托管平台的个人站点可能以项目名作子域名。
    return (!isPrivate || !domainWithoutSuffix || this.notes.isPublic(domainWithoutSuffix))
      && (!subdomain || subdomain.split(".").every((part) => this.notes.isPublic(part)));
  }

  private label(value: unknown): value is string {
    return typeof value === "string" && safeLabel.test(value) && this.notes.isPublic(value);
  }

  tag(dimension: string, name: string) {
    return dimensions.has(dimension) && this.label(name);
  }

  /** 只保留同站公开路径；私有编辑页、临时授权地址、查询串和锚点不能进入共享入口。 */
  url(raw: unknown, host: string): string | null {
    if (typeof raw !== "string" || !this.publicHost(host)) return null;
    try {
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
          !this.publicHost(url.hostname) || domain(url.hostname).domain !== domain(host).domain) return null;
      const path = decodeURIComponent(url.pathname);
      const pathText = path.replace(/\.(?:php\d?|aspx?|jsp|html?)(?=\/|$)/gi, "");
      if (/%[a-f\d]{2}|@|\/(?:drafts?|oauth|reset|verify|callback|token)(?:\/|$)/i.test(path) ||
          /\/(?:account|profile|user|users|u|dashboard|my)\/(?!(?:edit|settings|profile|submit|new|login)(?:\/)?$)[^/]+/i.test(pathText) ||
          !this.notes.isPublicPath(pathText)) return null;
      return url.origin + url.pathname;
    } catch { return null; }
  }

  contributionTag(tag: { dimension?: unknown; name?: unknown } | null) {
    return typeof tag?.dimension === "string" && typeof tag.name === "string" && this.tag(tag.dimension, tag.name)
      && meaningful(tag.name) && !/^(?:待探查入口|竞品反链挖掘)$/.test(tag.name.trim());
  }

  /** 对脱敏后的新站再检查一次。客户端和公共库沿用同一套准入条件。 */
  contributionIssue(host: string, entry: unknown, site: Record<string, unknown>): string | null {
    if (!this.url(entry, host)) return "缺少公开入口";
    if (!SITE_STATUSES.some((s) => s === site.status)) return "缺少站点状态";
    if (!this.label(site.linkType) || !meaningful(site.linkType)) return "缺少外链类型";
    if (!Array.isArray(site.tags) || !site.tags.slice(0, 30).some((tag) => this.contributionTag(tag))) return "缺少有效标签";
    if (site.status === "blocked" || site.status === "unsupported") {
      if (typeof site.blockCode !== "string" || !Object.hasOwn(BLOCK_CODES, site.blockCode) ||
          typeof site.blockReason !== "string" || !meaningful(this.notes.playbook(site.blockReason))) return "缺少无法发送的原因";
    }
    return null;
  }

  site(site: SiteInput) {
    const { sourceHost, status, blockCode, attributes: attrs = {} } = site;
    if (!this.publicHost(sourceHost) || !SITE_STATUSES.some((s) => s === status)) return null;
    const clean: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(attributes.shape)) {
      if (attrs[key] === undefined) continue;
      const result = rule.safeParse(attrs[key]);
      if (result.success && result.data !== undefined) clean[key] = result.data;
    }
    for (const key of ["entryUrl", "submitUrl"]) {
      const url = this.url(attrs[key], sourceHost);
      if (url) clean[key] = url;
    }
    if (Array.isArray(attrs.requiredFields)) clean.requiredFields = attrs.requiredFields.filter((v) => this.label(v));
    for (const key of ["language", "linkPlacement"]) if (this.label(attrs[key])) clean[key] = attrs[key];
    return {
      sourceHost, entryUrl: this.url(site.entryUrl, sourceHost) ?? "https://" + sourceHost + "/",
      title: this.label(site.title) ? site.title : undefined,
      linkType: this.label(site.linkType) ? site.linkType : undefined, status,
      blockCode: blockCode && Object.hasOwn(BLOCK_CODES, blockCode) ? blockCode : null,
      blockReason: site.blockReason ? this.notes.playbook(site.blockReason).slice(0, 500) : null,
      attributes: clean, exploredAt: z.iso.datetime().safeParse(site.exploredAt).data,
    };
  }

  recipe(host: string, rawUrl: string, rawSteps: RecipeStep[]) {
    const startUrl = this.url(rawUrl, host);
    if (!startUrl || !Array.isArray(rawSteps) || !rawSteps.length) return null;
    // 已填写的值有时会出现在后续控件的文字里，不能只检查当前步骤。
    const entered = new PublicNotes([], rawSteps.flatMap((s) =>
      s?.op === "type" || s?.op === "paste_link" ? [s.value, s.example] : []));
    const steps: RecipeStep[] = [];
    for (const raw of rawSteps) {
      const parsed = stepShape.safeParse(raw);
      if (!parsed.success) return null; // 不用残缺的步骤覆盖可用配方
      const step: RecipeStep = parsed.data;
      if (step.target) {
        for (const key of ["tag", "role", "type", "name", "placeholder", "fieldKey"] as const) {
          const v = step.target[key];
          if (!v || (v.length <= 120 && !/[\r\n]/.test(v) && this.notes.isPublic(v) && entered.isPublic(v))) continue;
          if (key === "tag") return null;
          if (key === "name") step.target.name = "";
          else delete step.target[key];
        }
      }
      if (step.op === "navigate") {
        const url = this.url(raw.url, host);
        if (!url) return null;
        step.url = url;
      }
      if ((step.slot === "content" || step.op === "paste_link") && typeof raw.example === "string" && raw.example.trim()) {
        step.example = publicExample(raw.example, step);
      }
      if (step.op === "select") {
        if (!this.label(raw.value) || !entered.isPublic(raw.value)) return null;
        step.value = raw.value;
      }
      steps.push(step);
    }
    return { startUrl, steps };
  }

  template(host: string, raw: CloudEnrichedSitePayload["httpTemplate"]) {
    if (!raw) return null;
    const parsed = templateShape.safeParse(raw);
    const pageUrl = this.url(raw.pageUrl, host);
    const endpointUrl = this.url(raw.endpointUrl, host);
    if (!parsed.success || !pageUrl || !endpointUrl) return null;
    const fields = [...Object.keys(parsed.data.fieldMap), ...parsed.data.hiddenFieldNames];
    if (fields.some((key) => !this.label(key))) return null;
    return { ...parsed.data, pageUrl, endpointUrl, staticFields: {}, successHints: [] };
  }

  referrers(rows: CloudMinerReferrerInput[], monitor = false) {
    return rows.flatMap(({ referrerHost, sourceUrl, authorityScore, linkRel, lang }) => {
      if (!this.publicHost(referrerHost)) return [];
      return [{
        referrerHost,
        sourceUrl: (!monitor && this.url(sourceUrl, referrerHost)) || "https://" + referrerHost + "/",
        authorityScore: typeof authorityScore === "number" ? authorityScore : null,
        linkRel: linkRel && ["dofollow", "nofollow", "ugc", "sponsored"].includes(linkRel) ? linkRel : null,
        lang: lang && /^[a-z]{2}(-[a-z]{2})?$/i.test(lang) ? lang : null,
      }];
    });
  }

  enriched(sites: CloudEnrichedSitePayload[]) {
    return sites.flatMap((raw) => {
      const site = this.site(raw);
      if (!site) return [];
      const tags = raw.tags.filter((t) => this.tag(t.dimension, t.name)).map(({ dimension, name, source, confidence }) =>
        ({ dimension, name, source, confidence }));
      return [{ ...site, tags, httpTemplate: this.template(raw.sourceHost, raw.httpTemplate) }];
    });
  }

  /** 管理员手工导入也必须走相同的站点、笔记、回放及模板投影，不能直接提交本机原始 JSON。 */
  snapshot(snap: SharedRows) {
    const validHost = (row: Record<string, unknown>) => this.publicHost(String(row.source_host));
    const validTag = (row: Record<string, unknown>) => this.tag(String(row.dimension), String(row.name ?? row.tag_name));
    return {
      dimensions: snap.dimensions.filter((d) => dimensions.has(String(d.key)))
        .map((d) => ({ ...d, label: this.notes.text(String(d.label)), hint: this.notes.text(String(d.hint)) })),
      tags: snap.tags.filter((t) => validTag(t) && this.label(t.name_key)),
      aliases: snap.aliases.filter((a) => validTag(a) && this.label(a.alias) && this.label(a.alias_key)),
      blacklist: snap.blacklist.filter((b) => this.publicHost(String(b.domain))),
      sites: snap.sites.flatMap((row) => {
        const site = this.site({
          sourceHost: String(row.source_host), entryUrl: String(row.entry_url),
          title: row.title as string, linkType: row.link_type as string, status: String(row.status),
          blockCode: row.block_code as string, blockReason: row.block_reason as string,
          exploredAt: row.explored_at as string, attributes: JSON.parse(String(row.attributes_json || "{}")),
        });
        return site ? [{
          source_host: site.sourceHost, entry_url: site.entryUrl, title: site.title, link_type: site.linkType,
          status: site.status, block_code: site.blockCode, block_reason: site.blockReason,
          attributes_json: JSON.stringify(site.attributes), explored_at: site.exploredAt,
          created_at: row.created_at, updated_at: row.updated_at,
        }] : [];
      }),
      siteTags: snap.siteTags.filter((t) => validHost(t) && validTag(t)),
      playbooks: snap.playbooks.filter(validHost).map((row) => ({
        ...row, ai_notes: this.notes.playbook(String(row.ai_notes)), human_guidance: this.notes.playbook(String(row.human_guidance)),
        change_note: "更新站点操作经验",
      })).filter((p) => p.ai_notes || p.human_guidance),
      recipes: snap.recipes.flatMap((row) => {
        const clean = this.recipe(String(row.source_host), String(row.start_url), JSON.parse(String(row.steps_json)));
        return clean ? [{ ...row, start_url: clean.startUrl, steps_json: JSON.stringify(clean.steps) }] : [];
      }),
      httpTemplates: snap.httpTemplates.flatMap((row) => {
        const clean = this.template(String(row.source_host), {
          kind: String(row.kind), status: String(row.status), pageUrl: String(row.page_url), endpointUrl: String(row.endpoint_url),
          method: String(row.method), payloadFormat: String(row.payload_format), contentFormat: String(row.content_format),
          fieldMap: JSON.parse(String(row.field_map_json)), hiddenFieldNames: JSON.parse(String(row.hidden_field_names_json ?? "[]")),
          staticFields: {}, successHints: [],
        });
        return clean ? [{
          ...row, page_url: clean.pageUrl, endpoint_url: clean.endpointUrl, field_map_json: JSON.stringify(clean.fieldMap),
          hidden_field_names_json: JSON.stringify(clean.hiddenFieldNames), static_fields_json: "{}", success_hints_json: "[]",
        }] : [];
      }),
    };
  }
}
