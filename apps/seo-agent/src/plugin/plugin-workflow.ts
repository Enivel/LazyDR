import { createDeepSeekJsonCompletion } from "../config/deepseek.js";

const pluginAnalysisModel = process.env.DEEPSEEK_PLUGIN_ANALYSIS_MODEL ??
  process.env.DEEPSEEK_DOMAIN_ANALYSIS_MODEL ??
  "deepseek-v4-flash";

type PluginPageInput = {
  url: string;
  title?: string;
  description?: string;
  text?: string;
  html?: string;
  rawHtmlPreview?: string;
  cleanMetadata?: unknown;
  wixComments?: unknown;
  forms?: unknown[];
  submissionExamples?: unknown[];
  links?: unknown[];
};

type PluginProjectInput = {
  id?: string;
  name?: string;
  project_summary?: string | null;
  landing_page_url?: string;
  sender_email?: string | null;
  image_url?: string | null;
  project_assets_json?: string | null;
};

type PluginFillField = {
  selector?: string;
  name?: string;
  frameId?: number | null;
  value?: string;
  anchorText?: string | null;
  fileAssetId?: string | null;
  reason?: string;
};

type PluginFormFillResult = {
  fields?: PluginFillField[];
  warnings?: string[];
  summary?: string;
  modelMessage: string;
};

export async function analyzePluginPage({
  sourceHost,
  page,
}: {
  sourceHost: string;
  page: PluginPageInput;
}) {
  const payload = await createDeepSeekJsonCompletion({
    model: pluginAnalysisModel,
    system: [
      "你是 SEO 外链人工发送插件的站点分析器，只返回 JSON。",
      "你要判断当前网站是什么类型、属于什么行业细分、是否存在可提交项目信息的入口，以及提交方式。",
      "categoryName/subcategoryName 只描述网站本身类型和行业属性，不要写评论区、表单、软文这些投放位置。",
      "submissionType 才描述提交/外链方式，例如公开提交表单、联系表单、博客评论外链、论坛帖子外链、付费收录、需要反链交换、无提交入口。",
      "优先使用给定分类；不匹配时可以新建短分类。",
      "如果页面显示需要登录、付费、反链交换、审核、验证码，要明确标注。",
    ].join("\n"),
    user: JSON.stringify({
      outputSchema: {
        categoryName: "string",
        subcategoryName: "string",
        submissionType: "string",
        paidRequired: "boolean|null",
        loginRequired: "boolean|null",
        reciprocalRequired: "boolean|null",
        confidence: "number 0-1",
        summary: "string, <=120 Chinese chars",
        evidence: "string, <=160 Chinese chars",
      },
      sourceHost,
      categories: defaultCategories(),
      submissionTypes: defaultSubmissionTypes(),
      page: compactPage(page),
    }),
  });

  return payload as {
    categoryName?: string;
    subcategoryName?: string;
    submissionType?: string;
    paidRequired?: boolean | null;
    loginRequired?: boolean | null;
    reciprocalRequired?: boolean | null;
    autoSubmitPossible?: boolean | null;
    confidence?: number;
    summary?: string;
    evidence?: string;
  };
}

export async function generatePluginFormFill({
  project,
  profile,
  page,
  imageAssets,
}: {
  project: PluginProjectInput;
  profile?: Record<string, unknown>;
  page: PluginPageInput;
  imageAssets?: unknown[];
}) {
  const modelMessage = buildPluginFormFillMessage({ project, profile, page, imageAssets });
  const payload = await createDeepSeekJsonCompletion({
    model: pluginAnalysisModel,
    system: pluginFormFillSystemPrompt(),
    user: modelMessage,
  });

  const fill = payload as {
    fields?: PluginFillField[];
    warnings?: string[];
    summary?: string;
  };
  return {
    ...validateLandingPageIncluded(fill, project),
    modelMessage,
  } satisfies PluginFormFillResult;
}

export async function generatePluginFocusedFieldFill({
  project,
  profile,
  page,
  field,
  previousModelMessage,
}: {
  project: PluginProjectInput;
  profile?: Record<string, unknown>;
  page: PluginPageInput;
  field: unknown;
  previousModelMessage?: string;
}) {
  const fullPageFillMessage = previousModelMessage
    ? ""
    : buildPluginFormFillMessage({ project, profile, page, imageAssets: [] });
  const modelMessage = JSON.stringify({
    outputSchema: {
      field: {
        selector: "string, must copy targetField.selector",
        frameId: "number|null, copy from targetField when present; use 0 for the main page",
        value: "string",
        reason: "string, <=60 Chinese chars",
      },
      warnings: ["string"],
      summary: "string, <=100 Chinese chars",
    },
    previousFullPageFillMessage: previousModelMessage
      ? trimText(previousModelMessage, 80_000)
      : trimText(fullPageFillMessage, 80_000),
    project: compactProject(project),
    siteProfile: profile ?? null,
    page: compactPage(page),
    targetField: field,
    instruction: previousModelMessage
      ? "只为 targetField 生成一个 value。充分复用 previousFullPageFillMessage 里的 page.title、page.description、表单字段、项目资料和字段判断；不要给其他字段生成值。"
      : "没有历史补全上下文。请把 previousFullPageFillMessage 当作一次完整填写表单的页面上下文，只根据 page.title、page.description、表单字段和项目资料判断，再只为 targetField 生成一个 value；不要给其他字段生成值。",
  });
  const payload = await createDeepSeekJsonCompletion({
    model: pluginAnalysisModel,
    system: pluginFormFillSystemPrompt(),
    user: modelMessage,
  }) as {
    field?: PluginFillField;
    fields?: PluginFillField[];
    warnings?: string[];
    summary?: string;
  };
  const fallbackSelector = field && typeof field === "object" && !Array.isArray(field)
    ? String((field as Record<string, unknown>).selector || (field as Record<string, unknown>).name || "")
    : "";
  const fallbackFrameId = field && typeof field === "object" && !Array.isArray(field)
    ? normalizeOptionalFrameId((field as Record<string, unknown>).frameId)
    : null;
  const generatedField = payload.field || (Array.isArray(payload.fields) ? payload.fields[0] : null) || {};
  const fill = {
    fields: [{
      ...generatedField,
      selector: fallbackSelector || generatedField.selector,
      frameId: fallbackFrameId ?? normalizeOptionalFrameId(generatedField.frameId),
    }],
    warnings: payload.warnings,
    summary: payload.summary,
  };
  return {
    ...validateLandingPageIncluded(fill, project),
    modelMessage,
  } satisfies PluginFormFillResult;
}

function pluginFormFillSystemPrompt() {
  return [
    "你是 SEO 外联表单填写助手，只返回 JSON。",
    "任务是根据项目资料、目标网站类型和当前页面表单字段，生成字段填写映射。",
    "不要要求点击最终提交按钮。只生成可填字段的值。",
    "外链任务通常需要包含项目落地页链接 landingPageUrl，但必须先判断字段含义：只有 website/url/link/homepage 或评论/留言/正文内容字段适合承载链接时才写入链接。",
    "严禁把 landingPageUrl 塞进 username/name/author/title/email/category/captcha/search/password 等不适合放链接的字段。字段不适合放链接时，按字段本身含义填写或跳过。",
    "username/name/author/display name/nickname/昵称/用户名/姓名/名称 这类字段在博客评论、留言板、论坛回复里经常会变成链接锚文本。此时不要填写随机人名或普通个人姓名；优先填写项目名、品牌名、产品名，或贴合项目功能和 SEO 目标的短关键词短语。",
    "如果 name 字段明显是联系人姓名、真实姓名、收件人姓名或账单姓名，才可以填写自然的人名；否则按外链锚文本处理。",
    "锚文本型名称要短、自然、可公开展示，避免堆砌关键词。优先级：project.name > 项目品牌名 > 2-4 个词的核心功能短语 > 页面语境下自然的产品称呼。",
    "如果页面有独立 website/url/link/homepage 字段，优先把 landingPageUrl 放到该字段。",
    "如果只有评论/留言/正文内容字段适合放链接，评论只根据 page.title 和 page.description 写自然内容，不要依赖正文、HTML 或评论样例。",
    "评论不一定要介绍我们的产品。优先针对当前文章/页面内容写自然评论，只在合适位置顺带放入项目链接，避免生硬推广。",
    "如果 page.wixComments.detected=true，说明当前是 Wix Comments 富文本评论区：评论字段 value 只输出自然纯文本，不要输出 HTML；可以额外返回 anchorText，程序会把 anchorText 粘贴成指向 landingPageUrl 的富文本链接。",
    "Wix 评论内容只参考 page.title 和 page.description 生成；不要根据 cleanedHtml/rawHtmlPreview/text/submissionExamples 生成评论。",
    "如果现有评论展示的是纯 URL，就用纯 URL；如果别人把链接放在一句话后面，就模仿这种格式。不要使用 HTML anchor，除非页面样例明显使用 HTML。",
    "内容要针对目标网站改写，避免机械复制项目介绍。",
    "如果字段含义不清楚或不应填写，跳过该字段。",
    "如果字段是文件上传字段，并且 imageAssets 里有合适图片，返回 fileAssetId；不要把本地路径或图片 URL 填进文件字段。",
    "选择图片时根据字段含义匹配：logo/icon/avatar 优先选 logo，screenshot/preview/demo 优先选产品截图，cover/banner/hero 优先选封面图。",
    "如果页面要求登录、验证码、付费或反链交换，要在 warnings 中说明。",
  ].join("\n");
}

function buildPluginFormFillMessage({
  project,
  profile,
  page,
  imageAssets,
}: {
  project: PluginProjectInput;
  profile?: Record<string, unknown>;
  page: PluginPageInput;
  imageAssets?: unknown[];
}) {
  return JSON.stringify({
    outputSchema: {
      fields: [
        {
          selector: "string, stable CSS selector or field key from input",
          frameId: "number|null, copy from the input field when present; use 0 for the main page",
          value: "string",
          anchorText: "string|null, optional short public link text for rich-text comment editors; do not include HTML",
          fileAssetId: "string|null, only for input[type=file] when one provided image asset fits",
          reason: "string, <=60 Chinese chars",
        },
      ],
      warnings: ["string"],
      summary: "string, <=100 Chinese chars",
    },
    project: compactProject(project),
    fieldPolicy: {
      anchorTextNameFields: [
        "username",
        "name",
        "author",
        "display name",
        "nickname",
        "用户名",
        "昵称",
        "名称",
      ],
      rule: "这些字段如果位于评论区、留言板、论坛回复、访客留言、目录提交等外链场景，通常会成为公开链接锚文本。应填写项目名、品牌名、产品名或项目核心功能关键词，不要填写随机人名。",
      exception: "只有字段明确要求真实联系人姓名、账单姓名、收件人姓名时，才按人名填写。",
      examples: [
        "项目名: AnySpeech",
        "品牌/产品名: Gothic 1 Remake",
        "功能关键词: AI Voice Generator",
        "功能关键词: Mac Screenshot Tool",
      ],
    },
    imageAssets: Array.isArray(imageAssets) ? imageAssets.slice(0, 20) : [],
    siteProfile: profile ?? null,
    page: compactPage(page),
  });
}

function compactPage(page: PluginPageInput) {
  return {
    url: page.url,
    title: trimText(page.title, 160),
    description: trimText(page.description, 500),
    wixComments: page.wixComments ?? null,
    forms: Array.isArray(page.forms) ? page.forms.slice(0, 12) : [],
  };
}

function validateLandingPageIncluded(
  fill: {
    fields?: PluginFillField[];
    warnings?: string[];
    summary?: string;
  },
  project: PluginProjectInput,
) {
  const landingPageUrl = String(project.landing_page_url || "").trim();
  if (!landingPageUrl) return fill;
  const fields = Array.isArray(fill.fields) ? [...fill.fields] : [];
  if (fields.some((field) => typeof field.value === "string" && containsUrl(field.value, landingPageUrl))) {
    return { ...fill, fields };
  }
  return appendWarning(fill, fields, "模型没有在本次输出中放入项目落地页链接；程序未自动补链，请人工确认字段是否适合放链接。");
}

function normalizeOptionalFrameId(frameId: unknown) {
  if (frameId === undefined || frameId === null || frameId === "") return null;
  const value = Number(frameId);
  return Number.isFinite(value) ? value : null;
}

function containsUrl(value: string, url: string) {
  const normalizedValue = normalizeUrlForCompare(value);
  const normalizedUrl = normalizeUrlForCompare(url);
  return normalizedValue.includes(normalizedUrl) || value.includes(url);
}

function normalizeUrlForCompare(value: string) {
  return value.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/g, "").toLowerCase();
}

function appendWarning(
  fill: { warnings?: string[]; summary?: string },
  fields: PluginFillField[],
  warning: string,
) {
  return {
    ...fill,
    fields,
    warnings: [...(Array.isArray(fill.warnings) ? fill.warnings : []), warning],
  };
}

function compactProject(project: PluginProjectInput) {
  return {
    name: project.name,
    summary: trimText(project.project_summary, 2000),
    landingPageUrl: project.landing_page_url,
    senderEmail: project.sender_email,
    imageUrl: project.image_url,
    assets: trimText(project.project_assets_json, 3000),
  };
}

function defaultCategories() {
  return [
    { categoryName: "目录/导航站", subcategories: ["行业导航站", "工具导航站", "AI工具目录", "SaaS目录", "黄页企业目录", "本地商家目录"] },
    { categoryName: "工具站", subcategories: ["AI工具站", "Mac应用站", "开发者工具", "生产力工具", "营销SEO工具", "设计工具"] },
    { categoryName: "内容/媒体站", subcategories: ["科技博客", "商业博客", "行业媒体", "教程站", "软文赞助站"] },
    { categoryName: "社区/互动站", subcategories: ["论坛", "问答站", "评论区", "留言板", "用户资料页"] },
    { categoryName: "产品展示/提交站", subcategories: ["Startup目录", "产品榜单", "Alternative页面", "Review榜单站", "Newsletter资源提交页"] },
    { categoryName: "其他", subcategories: ["无法判断", "低价值", "不可复用"] },
  ];
}

function defaultSubmissionTypes() {
  return [
    "公开提交表单",
    "联系表单",
    "博客评论外链",
    "留言板外链",
    "论坛帖子外链",
    "用户资料页",
    "正文软文",
    "付费收录",
    "需要反链交换",
    "无提交入口",
    "无法判断",
  ];
}

function inferParameterSource(name: string, value: unknown, field?: Record<string, unknown>) {
  const haystack = fieldHaystack(name, value, field);
  if (/mail|email|e-mail/.test(haystack)) return "senderEmail";
  if (/url|website|site|link|homepage|domain/.test(haystack)) return "landingPageUrl";
  if (/title|name|product|company|app/.test(haystack)) return "projectName";
  if (/desc|summary|bio|about|intro|message|content/.test(haystack)) return "generatedDescription";
  if (/image|logo|avatar|icon|screenshot/.test(haystack)) return "imageUrl";
  return "unknown";
}

function inferFieldMeaning(name: string, value: unknown, field?: Record<string, unknown>) {
  const haystack = fieldHaystack(name, value, field);
  if (/captcha|verify|verification|验证码|校验/.test(haystack)) return "验证码或校验字段";
  if (/mail|email|e-mail|邮箱/.test(haystack)) return "联系邮箱";
  if (/url|website|site|link|homepage|domain|网址|链接|官网/.test(haystack)) return "项目网址或落地页";
  if (/company|product|app|tool|title|name|名称|公司|产品/.test(haystack)) return "项目或公司名称";
  if (/desc|summary|bio|about|intro|message|content|comment|description|介绍|简介|内容|留言/.test(haystack)) return "项目介绍或提交说明";
  if (/category|type|tag|industry|分类|类型|行业/.test(haystack)) return "分类或行业选择";
  if (/image|logo|avatar|icon|screenshot|file|upload|图片|上传/.test(haystack)) return "图片或文件上传";
  if (/agree|terms|privacy|consent|subscribe|同意|条款|隐私/.test(haystack)) return "协议确认或订阅选项";
  return "未知字段";
}

function fieldHaystack(name: string, value: unknown, field?: Record<string, unknown>) {
  return [
    name,
    value,
    field?.name,
    field?.id,
    field?.label,
    field?.placeholder,
    field?.ariaLabel,
    field?.type,
    field?.tag,
  ].map((item) => String(item ?? "")).join(" ").toLowerCase();
}

function trimText(value: unknown, maxLength: number) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}
