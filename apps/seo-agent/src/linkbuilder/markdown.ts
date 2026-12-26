/**
 * 标准文章 Markdown 解析与转换工具：
 * - 支持解析 YAML Frontmatter（title / slug / summary / tags / coverImageUrl / canonicalUrl / targetUrl）
 * - 将 Markdown 转为干净标准的语义 HTML（保留标题、列表、代码块、引用、图片与 <a> 超链接，便于富文本平台原样粘贴）
 * - 提取纯文本与外链列表（供核验与自动推断目标链接）
 */

export type ParsedMarkdownArticle = {
  title: string;
  slug?: string;
  summary?: string;
  tags: string[];
  coverImageUrl?: string;
  canonicalUrl?: string;
  targetUrl?: string;
  bodyMarkdown: string;
};

/** 仅允许安全的 http(s) 协议链接，避免注入 javascript: 等非法地址 */
function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 生成简洁 URL Slug */
export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return base || `article-${Date.now().toString(36)}`;
}

/**
 * 解析带可选 YAML Frontmatter 的 Markdown 文本。
 * 兼容常见键名（如 cover_image / coverImageUrl、canonical_url / canonicalUrl、description / summary）。
 */
export function parseFrontmatterMarkdown(raw: string): ParsedMarkdownArticle {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const meta: Record<string, string | string[]> = {};
  let body = normalized;

  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (fmMatch) {
    const yamlBlock = fmMatch[1];
    body = fmMatch[2].trim();
    let currentListKey: string | null = null;
    for (const rawLine of yamlBlock.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (currentListKey && line.startsWith("- ")) {
        const val = line.slice(2).trim().replace(/^["']|["']$/g, "");
        if (val) {
          const prev = meta[currentListKey];
          meta[currentListKey] = Array.isArray(prev) ? [...prev, val] : [val];
        }
        continue;
      }
      currentListKey = null;
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const rawVal = kv[2].trim();
      if (!rawVal) {
        currentListKey = key;
        meta[key] = [];
      } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
        meta[key] = rawVal
          .slice(1, -1)
          .split(",")
          .map((item) => item.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      } else {
        meta[key] = rawVal.replace(/^["']|["']$/g, "");
      }
    }
  }

  const pickStr = (...keys: string[]) => {
    for (const k of keys) {
      const v = meta[k.toLowerCase()];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };

  let title = pickStr("title") ?? "";
  // 若 Frontmatter 没写 title，自动尝试从正文第一行 `# 标题` 提取并去掉重复 H1
  if (!title) {
    const h1 = /^#\s+(.+?)\s*(?:\n|$)/.exec(body);
    if (h1) {
      title = h1[1].trim();
      body = body.slice(h1[0].length).trim();
    }
  }

  const rawTags = meta["tags"] ?? meta["keywords"];
  const tags = Array.isArray(rawTags)
    ? rawTags.map((t) => t.trim()).filter(Boolean)
    : typeof rawTags === "string"
      ? rawTags.split(/[,，]/).map((t) => t.trim()).filter(Boolean)
      : [];

  return {
    title,
    slug: pickStr("slug"),
    summary: pickStr("summary", "description", "subtitle", "excerpt"),
    tags: tags.slice(0, 8),
    coverImageUrl: pickStr("coverimageurl", "cover_image", "cover", "image"),
    canonicalUrl: pickStr("canonicalurl", "canonical_url", "canonical"),
    targetUrl: pickStr("targeturl", "target_url"),
    bodyMarkdown: body,
  };
}

/** 渲染行内 Markdown（代码、图片、超链接、加粗、斜体） */
function renderInline(line: string): string {
  // 先保护行内代码，避免内部字符被二次替换
  const codes: string[] = [];
  let text = line.replace(/`([^`]+)`/g, (_m, code: string) => {
    const token = `\u0000CODE${codes.length}\u0000`;
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });

  text = escapeHtml(text);

  // 图片 ![alt](url)
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, alt: string, url: string) => {
    const href = safeHref(url.replace(/&amp;/g, "&"));
    return href ? `<img src="${escapeHtml(href)}" alt="${alt}" />` : alt;
  });

  // 超链接 [anchor](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, label: string, url: string) => {
    const href = safeHref(url.replace(/&amp;/g, "&"));
    return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
  });

  // 加粗与斜体
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");

  // 还原行内代码
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codes[Number(idx)] ?? "");
  return text;
}

/** 将标准 Markdown 转为语义干净的 HTML（用于 Medium / Substack / Blogger / WordPress 富文本粘贴） */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块 ```lang ... ```
    const fence = /^```([a-zA-Z0-9_-]*)/.exec(trimmed);
    if (fence) {
      const lang = fence[1];
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // 标题 # ~ ######
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    // 引用块 >
    if (trimmed.startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        buf.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote><p>${buf.map(renderInline).join("<br />")}</p></blockquote>`);
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // 普通段落（连续非空且非块级标记的行合并）
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(```|#{1,6}\s|>|[-*+]\s|\d+\.\s|-{3,}$|\*{3,}$)/.test(lines[i].trim())
    ) {
      para.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${para.map(renderInline).join(" ")}</p>`);
  }

  return out.join("\n");
}

/** 提取纯文本（用于粘贴纯文本 fallback 与公开核验文本片段） */
export function markdownToPlain(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[#>*\-\d.]+\s+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 提取 Markdown / HTML 正文中的全部 http(s) 链接（去重保序） */
export function extractMarkdownLinks(markdown: string): string[] {
  const urls: string[] = [];
  const push = (raw: string) => {
    const href = safeHref(raw);
    if (href && !urls.includes(href)) urls.push(href);
  };
  for (const m of markdown.matchAll(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/gi)) push(m[1]);
  for (const m of markdown.matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"']+)["']/gi)) push(m[1]);
  return urls;
}
