interface DraftField {
  tag: string; type?: string; role?: string; name?: string; fieldKey?: string; placeholder?: string; value?: string; href?: string; required?: boolean;
}
interface DraftPage {
  url: string; pageId: number; title: string; text: string; elements: DraftField[];
}
interface DraftProject {
  name: string; landingPageUrl: string; assets?: Record<string, unknown> | null;
}
const DRAFT_PATH = /\/(?:submit(?:[-_](?:tool|site|listing|app|product))?|add[-_](?:site|tool|listing|app|product)|(?:listing|submission|tool|product)s?\/(?:new|submit|draft|edit)|drafts?)(?:[/.]|$)/i;
const REVIEW_PHRASE = /\b(?:done editing|final review|review (?:&|and) submit|it['’]s accurate|resume (?:your )?(?:draft|submission)|continue (?:your )?(?:draft|submission))\b|核对条目|编辑条目|确认并提交|继续草稿/i;
const REVIEW_SUBMISSION_RE = /\breview (?:your |the )?(?:listing|submission)\b/gi;
const MODERATION_SUBJECT_RE = /(?:we(?:'ll|’ll| will)?|i(?:'ll|’ll| will)?|(?:our |the )?(?:team|editors?|moderators?|staff)(?: will)?|they(?:'ll|’ll| will)?|will|to|human|manually)\s+$/i;
const EDIT_LISTING_HEADING_RE = /^\s*edit (?:your |the )?listing\s*[:→›]?$/im;
const LISTING_PREVIEW_RE = /\blisting preview\b/i;
const SAFE_REVIEW_CLICK = /^(?:(?:edit|review) (?:your |the )?(?:listing|details|submission|draft)(?:\s+[→›])?|back(?:\s+to\s+(?:edit|details))?|previous(?: step)?|close|dismiss|cancel|accept(?: all)? cookies?|拒绝可选 Cookie|关闭|返回|上一步|编辑(?:条目|详情|草稿))(?:\s*[:*])?$/i;
const PRIMARY_URL = /^(?:(?:your |(?:product|tool|app|startup|listing|project|company|site|canonical) )?(?:web\s*(?:site|address)(?: url| link)?|home\s*page(?: url| link)?|landing page(?: url| link)?)|(?:product|tool|app|startup|listing|project|site) url|网站(?:链接|地址)?|项目网址|产品网址|官网(?:网址|链接|地址)?|主页(?:链接|地址)?)$/i;
const NON_VALUE_LINE_RE = /^(?:(?:your )?email|tagline|one-line tagline|description|category|categories|pricing|required|optional|e\.g\.|example)\b/i;
const PRODUCT_NAME = /^(?:(?:product|tool|app|application|startup|listing|project|website|site) (?:name|title)|(?:name|title) of (?:the |your )?(?:product|tool|app|application|startup|listing|project|website|site)|(?:产品|工具|项目|网站|条目)(?:名称|标题))$/i;
const DEMO_FIELD = /\b(?:you\s*tube|vimeo|loom)\b|\b(?:demo|video|walkthrough|promo) (?:video|url|link)\b|\b(?:demo|intro|product|explainer|preview) video\b|演示视频|演示链接|视频(?:链接|网址|地址)/i;

function words(value = "") {
  return value.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}
function label(value = "") {
  return words(value.replace(/[([]\s*(?:optional|required|选填|必填)[)\]]|[*:：]/gi, ""));
}
function labels(el: DraftField) {
  return [el.name, el.fieldKey, el.placeholder].map(label);
}
export function isDirectoryProductNameField(...names: Array<string | undefined>) {
  return names.some((name) => PRODUCT_NAME.test(label(name)));
}
function httpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}
function websiteHost(raw = "") {
  const value = raw.trim();
  const url = httpUrl(value) ?? (/^(?:www\.)?[\w-]+(?:\.[\w-]+)+(?:[/:?]|$)/i.test(value) ? httpUrl(`https://${value}`) : null);
  return url?.hostname.replace(/^www\./i, "").replace(/\.$/, "") ?? null;
}
function projectName(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}
function videoKey(raw: unknown) {
  const u = httpUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, "");
  const ytId = host === "youtu.be" ? u.pathname.split("/")[1]
    : host === "youtube.com" || host === "youtube-nocookie.com" ? u.searchParams.get("v") ?? /^\/(?:shorts|embed|live)\/([^/]+)\/?$/.exec(u.pathname)?.[1] : null;
  if (ytId && /^[\w-]{11}$/.test(ytId)) return `youtube:${ytId}`;
  u.hash = "";
  return u.href;
}
export function isDemoField(...names: Array<string | undefined>) {
  return names.some((value) => DEMO_FIELD.test(label(value)));
}
export function isProjectDemo(project: DraftProject, value: string) {
  const key = videoKey(value);
  const assets = project.assets ?? {};
  return key !== null && [assets.demoVideoUrl, assets.demoUrl, assets.videoUrl, assets.youtubeUrl].some((url) => videoKey(url) === key);
}
function editFields(page: DraftPage) {
  return page.elements.filter((el) => !["button", "submit", "password", "file", "checkbox", "radio", "email", "hidden", "search"].includes(el.type ?? "") &&
    (el.tag === "input" || el.tag === "textarea" || el.role === "textbox" || el.type === "richtext"));
}
function hasReviewCopy(text: string, hasEditableIdentityInputs: boolean): boolean {
  if (REVIEW_PHRASE.test(text)) return true;
  if (EDIT_LISTING_HEADING_RE.test(text)) return true;
  if (!hasEditableIdentityInputs && LISTING_PREVIEW_RE.test(text)) return true;
  for (const line of text.split(/\r?\n/)) {
    REVIEW_SUBMISSION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = REVIEW_SUBMISSION_RE.exec(line)) !== null) {
      const before = line.slice(0, match.index);
      if (!MODERATION_SUBJECT_RE.test(before)) return true;
    }
  }
  return false;
}
function reviewValues(text: string, name: RegExp) {
  return text.slice(0, 12000).split(/\r?\n/).flatMap((line, i, lines) => {
    const m = /^\s*([^:：\n]{1,40}?)\s*[:：]\s*(.+)$/.exec(line);
    if (m && name.test(label(m[1]))) return [m[2].trim()];
    const next = lines[i + 1]?.trim();
    if (name.test(label(line)) && next) {
      const nextLabel = label(next);
      if (PRIMARY_URL.test(nextLabel) || PRODUCT_NAME.test(nextLabel) || NON_VALUE_LINE_RE.test(next)) return [];
      return [next];
    }
    return [];
  });
}
export function inspectDirectoryDraft(page: DraftPage, project: DraftProject) {
  const url = httpUrl(page.url);
  const fields = editFields(page);
  const websites = fields.filter((el) => labels(el).some((v) => PRIMARY_URL.test(v)));
  const names = fields.filter((el) => isDirectoryProductNameField(el.name, el.fieldKey, el.placeholder));
  const hasEditableIdentityInputs = websites.length > 0 || names.length > 0;
  const path = url?.pathname ?? "";
  const looksLikeReview = hasReviewCopy(`${page.title}\n${page.text.slice(0, 8000)}`, hasEditableIdentityInputs) ||
    page.elements.some((el) => /^edit (?:your |the )?listing$/i.test(label(el.name)));
  const wizard = DRAFT_PATH.test(path) || (websites.length > 0 && names.length > 0);
  const review = wizard && looksLikeReview;
  const matched = {
    wizard,
    review,
    scope: url ? `${page.pageId}:${url.origin}${path.replace(/\/+$/, "")}` : "",
    verified: false,
    conflict: null as string | null,
    nameMismatch: null as string | null,
  };
  if (!wizard) return matched;
  const hosts = [
    ...websites.map((el) => el.value),
    ...(review && websites.length === 0 ? reviewValues(page.text, PRIMARY_URL) : []),
    ...(review && websites.length === 0 ? page.elements.filter((el) => el.tag === "a" && PRIMARY_URL.test(label(el.name))).map((el) => el.href) : []),
  ].map(websiteHost).filter((host): host is string => Boolean(host));
  const expected = websiteHost(project.landingPageUrl);
  const otherHost = hosts.find((h) => h !== expected);
  if (otherHost) return { ...matched, conflict: `目录表单的官网属于 ${otherHost}，不是当前项目的 ${expected ?? "官网"}；未编辑或提交，请从当前项目的新条目入口开始。` };
  const verified = Boolean(expected && hosts.includes(expected));
  const titleValues = [
    ...names.map((el) => el.value ?? ""),
    ...(review && names.length === 0 ? reviewValues(page.text, PRODUCT_NAME) : []),
  ];
  const expectedName = projectName(project.name);
  if (expectedName && titleValues.some((s) => projectName(s) && projectName(s) !== expectedName)) {
    if (verified && names.length > 0 && !review) {
      return {
        ...matched,
        verified: true,
        conflict: null,
        nameMismatch: "目录表单的产品名称与当前项目不一致，请先改为当前项目名称后再继续。",
      };
    }
    return { ...matched, conflict: "目录表单预填了其他产品名称；未编辑或提交，请先确认草稿归属。" };
  }
  return { ...matched, verified };
}
export function directoryIdentityInputReason(page: DraftPage, project: DraftProject, field: DraftField, value: string) {
  if (!inspectDirectoryDraft(page, project).wizard) return null;
  if (labels(field).some((label) => PRIMARY_URL.test(label)) &&
      websiteHost(value) !== websiteHost(project.landingPageUrl)) {
    return "目录官网只能填写当前项目的官网，不能用其他项目或社交链接替代。";
  }
  if (isDirectoryProductNameField(field.name, field.fieldKey, field.placeholder) &&
      projectName(value) !== projectName(project.name)) {
    return "目录产品名称须与当前项目一致，不能改成别的产品。";
  }
  return null;
}
export function directoryAdvanceReason(page: DraftPage, project: DraftProject, verifiedScopes: ReadonlySet<string>, control?: DraftField) {
  const draft = inspectDirectoryDraft(page, project);
  if (draft.conflict) return draft.conflict;
  if (control && SAFE_REVIEW_CLICK.test(control.name?.trim() ?? "")) return null;
  if (draft.nameMismatch) return draft.nameMismatch;
  if (draft.review && !draft.verified && !verifiedScopes.has(draft.scope)) {
    return "当前目录复核页无法确认草稿官网属于本项目。先打开“Edit listing / 编辑条目”核对官网，不要直接继续或确认提交。";
  }
  const demos = editFields(page).filter((el) => isDemoField(...labels(el)));
  if (demos.some((el) => el.required && !el.value?.trim())) {
    return "目录要求真实演示视频。先填写项目配置的演示链接；未配置时停止并补齐项目资料。";
  }
  const reviewVideos = draft.review ? [
    ...reviewValues(page.text, DEMO_FIELD),
    ...page.elements.filter((el) => el.tag === "a" && isDemoField(el.name)).map((el) => el.href ?? ""),
  ] : [];
  if (demos.some((el) => el.value?.trim() && !isProjectDemo(project, el.value)) ||
      reviewVideos.some((url) => httpUrl(url) && !isProjectDemo(project, url))) {
    return "演示视频不是当前项目明确配置的链接；请清空选填字段，必填则先补真实演示链接。";
  }
  return null;
}
