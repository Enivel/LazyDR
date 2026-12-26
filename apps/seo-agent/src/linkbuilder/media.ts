import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { appRoot } from "../config/env.js";
import { browserManager, type IBrowserSession } from "./browser.js";
import { accountDomain, type LinkStore } from "./store.js";
import type { Project, ProjectMediaConfig, ProjectMediaItem, ProjectMediaKind, ProjectMediaSource } from "./types.js";

const execFileAsync = promisify(execFile);

export const PROJECT_MEDIA_DIR = resolve(appRoot, "data/project-media");
const SAFE_MEDIA_NAME = /^[a-zA-Z0-9_-]+\.(png|jpe?g|webp)$/;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_SCREENSHOTS = 6;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/gif": "gif",
  "image/bmp": "bmp",
};

/** 从项目落地页提取候选图标与 OG 图（浏览器页面内纯字符串脚本，兼容 tsx）。 */
const EXTRACT_PAGE_IMAGES = String.raw`() => {
  const toAbs = (raw) => {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
    try {
      const u = new URL(trimmed, location.href);
      return /^https?:$/.test(u.protocol) ? u.href : null;
    } catch {
      return null;
    }
  };
  const parseSize = (sizes) => {
    if (!sizes) return 0;
    const m = String(sizes).match(/(\d+)\s*[xX×]\s*(\d+)/);
    return m ? Math.max(Number(m[1]), Number(m[2])) : 0;
  };

  const icons = [];
  for (const el of Array.from(document.querySelectorAll('link[rel*="icon" i], link[rel="apple-touch-icon" i], link[rel="apple-touch-icon-precomposed" i], link[rel="mask-icon" i]'))) {
    const href = toAbs(el.getAttribute("href"));
    if (!href) continue;
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    const size = parseSize(el.getAttribute("sizes"));
    const isApple = rel.includes("apple-touch-icon");
    const isSvg = /\.svg(\?|$)/i.test(href) || (el.getAttribute("type") || "").includes("svg");
    const isIco = /\.ico(\?|$)/i.test(href);
    const score = (isApple ? 300 : 120) + Math.min(size, 512) - (isIco ? 90 : 0) - (isSvg ? 30 : 0);
    icons.push({ url: href, score });
  }

  const brandImgs = [];
  for (const img of Array.from(document.querySelectorAll("header img, nav img, [class*='logo' i] img, img[alt*='logo' i], img[src*='logo' i]"))) {
    const src = toAbs(img.currentSrc || img.getAttribute("src"));
    if (!src) continue;
    const rect = img.getBoundingClientRect();
    const w = img.naturalWidth || rect.width || 0;
    const h = img.naturalHeight || rect.height || 0;
    if (w < 16 || h < 16) continue;
    const ratio = w > 0 && h > 0 ? Math.max(w / h, h / w) : 10;
    const looksSquare = ratio <= 1.6;
    const isLogoAttr = /logo|brand|icon|mark|emblem/i.test(
      (img.getAttribute("alt") || "") + " " + (img.getAttribute("class") || "") + " " + src,
    );
    const score = (isLogoAttr ? 220 : 80) + (looksSquare ? 140 : 0) + Math.min(Math.max(w, h), 512) * 0.2;
    brandImgs.push({ url: src, score });
  }

  const ldLogos = [];
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      const data = JSON.parse(script.textContent || "");
      const walk = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        const logo = node.logo;
        const logoUrl = toAbs(typeof logo === "string" ? logo : logo?.url);
        if (logoUrl) ldLogos.push({ url: logoUrl, score: 260 });
        for (const v of Object.values(node)) if (typeof v === "object") walk(v);
      };
      walk(data);
    } catch {}
  }

  const ogCandidates = [
    toAbs(document.querySelector('meta[property="og:image:secure_url"]')?.getAttribute("content")),
    toAbs(document.querySelector('meta[property="og:image"]')?.getAttribute("content")),
    toAbs(document.querySelector('meta[name="twitter:image"]')?.getAttribute("content")),
    toAbs(document.querySelector('meta[name="twitter:image:src"]')?.getAttribute("content")),
  ].filter(Boolean);

  const uniq = (items) => {
    const seen = new Set();
    return items
      .sort((a, b) => b.score - a.score)
      .map((x) => x.url)
      .filter((u) => { if (seen.has(u)) return false; seen.add(u); return true; });
  };

  return {
    logoCandidates: uniq([...icons, ...ldLogos, ...brandImgs]).slice(0, 8),
    ogImageUrl: ogCandidates[0] || null,
  };
}`;

export function isValidMediaFileName(fileName: string): boolean {
  return SAFE_MEDIA_NAME.test(fileName);
}

export function mediaFilePath(fileName: string): string {
  if (!isValidMediaFileName(fileName)) throw new Error("无效的媒体文件名");
  return resolve(PROJECT_MEDIA_DIR, fileName);
}

export function mediaMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "png";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function mediaPublicApiPath(fileName: string): string {
  return `/api/publish/media/${encodeURIComponent(fileName)}`;
}

/** 轻量读取 PNG / JPEG / WebP 像素宽高，不依赖外部二进制。 */
export function inspectImageDimensions(buf: Buffer): { width?: number; height?: number; format?: "png" | "jpg" | "webp" } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: "png" };
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
      const h = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h, format: "webp" };
    }
    return { format: "webp" };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) { offset++; continue; }
      const marker = buf[offset + 1];
      if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
      const size = buf.readUInt16BE(offset + 2);
      if (size < 2) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && offset + 9 < buf.length) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7), format: "jpg" };
      }
      offset += 2 + size;
    }
    return { format: "jpg" };
  }
  return {};
}

function sniffImageExt(buf: Buffer, mimeHint?: string, urlHint?: string): string | null {
  const inspected = inspectImageDimensions(buf);
  if (inspected.format) return inspected.format;
  const head = buf.subarray(0, 256).toString("utf8").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "svg";
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return "ico";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "gif";
  const cleanMime = (mimeHint ?? "").split(";")[0].trim().toLowerCase();
  if (EXT_BY_MIME[cleanMime]) return EXT_BY_MIME[cleanMime];
  if (urlHint) {
    const m = /\.(png|jpe?g|webp|svg|ico|gif|bmp)(\?|#|$)/i.exec(urlHint);
    if (m) return m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
  }
  return null;
}

/**
 * 规范化图片到目录站最兼容的格式与尺寸：
 * - Logo：优先转为 512x512 方形 PNG（居中补透明边，避免被限制 1:1 比例或仅支持 PNG/JPG 的站点拒收）；
 * - Screenshot：转为 PNG（或保留 JPG），宽不超过 1440px，控制体积 <= 3MB。
 * 本机优先使用 Pillow，无 Pillow 时对常见格式回退 sips；若均不可用则保留兼容原图。
 */
async function normalizeImageToDisk(
  rawBuffer: Buffer,
  options: { kind: ProjectMediaKind; mimeHint?: string; urlHint?: string; padSquareLogo?: boolean },
): Promise<{ fileName: string; mimeType: string; width?: number; height?: number; sizeBytes: number }> {
  if (!rawBuffer.length) throw new Error("图片内容为空");
  if (rawBuffer.length > MAX_UPLOAD_BYTES) throw new Error("图片超过 10MB 大小限制");
  const ext = sniffImageExt(rawBuffer, options.mimeHint, options.urlHint);
  if (!ext) throw new Error("无法识别的图片格式（请使用 PNG / JPG / WebP）");

  mkdirSync(PROJECT_MEDIA_DIR, { recursive: true });
  const id = `m_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const inspected = inspectImageDimensions(rawBuffer);
  const ratio = inspected.width && inspected.height ? Math.max(inspected.width / inspected.height, inspected.height / inspected.width) : 0;
  const needsLogoSquare = options.kind === "logo" && (options.padSquareLogo ?? true) && (
    ext !== "png" || !inspected.width || !inspected.height || ratio > 1.15 || inspected.width < 128 || inspected.width > 1024
  );
  const needsScreenshotNorm = options.kind === "screenshot" && (
    !["png", "jpg"].includes(ext) || (inspected.width ?? 0) > 1600 || rawBuffer.length > 3 * 1024 * 1024
  );

  // 已符合标准且是浏览器通用格式，直接写入避免无谓重编码
  if (!needsLogoSquare && !needsScreenshotNorm && ["png", "jpg", "webp"].includes(ext)) {
    const fileName = `${id}.${ext}`;
    const targetPath = resolve(PROJECT_MEDIA_DIR, fileName);
    writeFileSync(targetPath, rawBuffer);
    return {
      fileName,
      mimeType: MIME_BY_EXT[ext] ?? "image/png",
      width: inspected.width,
      height: inspected.height,
      sizeBytes: rawBuffer.length,
    };
  }

  const tmpIn = resolve(tmpdir(), `${id}-in.${ext}`);
  const outName = `${id}.png`;
  const outPath = resolve(PROJECT_MEDIA_DIR, outName);
  writeFileSync(tmpIn, rawBuffer);

  try {
    let converted = false;
    if (ext !== "svg") {
      // 优先 Pillow：支持 ICO/WebP/GIF/JPEG/PNG，并可为 Logo 精准居中补透明方形边
      const pyScript = options.kind === "logo" && (options.padSquareLogo ?? true)
        ? `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGBA")
w, h = im.size
if w <= 0 or h <= 0:
    raise RuntimeError("empty image")
side = max(w, h)
target = 512 if side < 256 or side > 512 else side
scale = target / float(side)
nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
im = im.resize((nw, nh), Image.Resampling.LANCZOS)
canvas = Image.new("RGBA", (target, target), (0, 0, 0, 0))
canvas.paste(im, ((target - nw) // 2, (target - nh) // 2), im)
canvas.save(sys.argv[2], format="PNG", optimize=True)
`
        : `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
if im.mode not in ("RGB", "RGBA"):
    im = im.convert("RGBA")
w, h = im.size
if w > 1440:
    nh = max(1, int(round(h * (1440.0 / w))))
    im = im.resize((1440, nh), Image.Resampling.LANCZOS)
im.save(sys.argv[2], format="PNG", optimize=True)
`;
      for (const pyBin of [process.env.PYTHON3_BIN, "/opt/homebrew/bin/python3", "python3"].filter((x): x is string => Boolean(x))) {
        try {
          await execFileAsync(pyBin, ["-c", pyScript, tmpIn, outPath], { timeout: 15_000 });
          converted = existsSync(outPath) && statSync(outPath).size > 0;
          if (converted) break;
        } catch {
          converted = false;
        }
      }
    }

    if (!converted && process.platform === "darwin" && ext !== "svg") {
      try {
        await execFileAsync("/usr/bin/sips", ["-s", "format", "png", tmpIn, "--out", outPath], { timeout: 15_000 });
        converted = existsSync(outPath) && statSync(outPath).size > 0;
      } catch {
        converted = false;
      }
    }

    if (converted) {
      const outBuf = readFileSync(outPath);
      const dims = inspectImageDimensions(outBuf);
      return {
        fileName: outName,
        mimeType: "image/png",
        width: dims.width,
        height: dims.height,
        sizeBytes: outBuf.length,
      };
    }

    // SVG 等无法由 Pillow/sips 直接栅格化，若原图是兼容位图则降级原样保存
    if (["png", "jpg", "webp"].includes(ext)) {
      const fallbackName = `${id}.${ext}`;
      const fallbackPath = resolve(PROJECT_MEDIA_DIR, fallbackName);
      writeFileSync(fallbackPath, rawBuffer);
      return {
        fileName: fallbackName,
        mimeType: MIME_BY_EXT[ext] ?? "image/png",
        width: inspected.width,
        height: inspected.height,
        sizeBytes: rawBuffer.length,
      };
    }

    throw new Error(`图片格式（${ext.toUpperCase()}）暂不支持自动转换，请改传 PNG/JPG/WebP`);
  } finally {
    try { if (existsSync(tmpIn)) unlinkSync(tmpIn); } catch { /* ignore */ }
  }
}

/** 构造一条媒体记录。 */
function makeMediaItem(
  kind: ProjectMediaKind,
  saved: { fileName: string; mimeType: string; width?: number; height?: number; sizeBytes: number },
  source: ProjectMediaSource,
  extra?: { sourceUrl?: string | null; label?: string },
): ProjectMediaItem {
  return {
    id: saved.fileName.replace(/\.[^.]+$/, ""),
    kind,
    fileName: saved.fileName,
    mimeType: saved.mimeType,
    width: saved.width,
    height: saved.height,
    sizeBytes: saved.sizeBytes,
    source,
    sourceUrl: extra?.sourceUrl ?? null,
    label: extra?.label,
    updatedAt: new Date().toISOString(),
  };
}

/** 解析并保存前端上传的 Data URL 图片。 */
export async function saveUploadedMedia(input: {
  dataUrl: string;
  kind: ProjectMediaKind;
  label?: string;
}): Promise<ProjectMediaItem> {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(input.dataUrl.trim());
  if (!match) throw new Error("无效的图片数据，请选择 PNG/JPG/WebP 图片文件");
  const mime = match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!buffer.length) throw new Error("上传图片为空");
  const saved = await normalizeImageToDisk(buffer, {
    kind: input.kind,
    mimeHint: mime,
    padSquareLogo: input.kind === "logo",
  });
  return makeMediaItem(input.kind, saved, "upload", {
    label: input.label?.trim() || (input.kind === "logo" ? "手动上传 Logo" : "手动上传截图"),
  });
}

/** 下载远程图片并规范化后落盘缓存，保留真实 sourceUrl 供需要填链接的表单复用。 */
export async function saveRemoteImageAsMedia(
  url: string,
  kind: ProjectMediaKind,
  options?: { source?: ProjectMediaSource; label?: string; padSquareLogo?: boolean },
): Promise<ProjectMediaItem> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/png,image/jpeg,image/*,*/*;q=0.8",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const mime = response.headers.get("content-type") ?? "";
      if (mime && !mime.toLowerCase().includes("image") && !mime.toLowerCase().includes("octet-stream")) {
        throw new Error(`非图片响应：${mime}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 100) throw new Error("图片体积过小，疑似无效占位图");
      const saved = await normalizeImageToDisk(buffer, {
        kind,
        mimeHint: mime,
        urlHint: response.url || url,
        padSquareLogo: options?.padSquareLogo ?? (kind === "logo"),
      });
      return makeMediaItem(kind, saved, options?.source ?? "url", {
        sourceUrl: response.url || url,
        label: options?.label,
      });
    } catch (error) {
      lastErr = error;
    }
  }
  throw new Error(`下载图片失败（${url}）：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

/** 用页面内 Canvas 把任意可加载图片（包含 SVG）光栅化为 512x512 PNG Data URL。 */
async function rasterizeViaPage(session: IBrowserSession, imageUrl: string): Promise<Buffer | null> {
  const script = `(async (src) => {
    try {
      const img = new Image();
      img.crossOrigin = "anonymous";
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = rej;
        setTimeout(() => rej(new Error("timeout")), 8000);
        img.src = src;
      });
      const w = img.naturalWidth || 256;
      const h = img.naturalHeight || 256;
      const side = Math.max(w, h, 256);
      const target = Math.min(512, side);
      const scale = target / Math.max(w, h);
      const nw = Math.max(1, Math.round(w * scale));
      const nh = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement("canvas");
      canvas.width = target;
      canvas.height = target;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(img, Math.round((target - nw) / 2), Math.round((target - nh) / 2), nw, nh);
      return canvas.toDataURL("image/png");
    } catch { return null; }
  })(${JSON.stringify(imageUrl)})`;
  const dataUrl = await session.evalString<string | null>(script).catch(() => null);
  if (!dataUrl || !dataUrl.startsWith("data:image/png;base64,")) return null;
  return Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
}

/** 读取项目已配置且文件仍存在的本地图片素材。 */
export function readProjectMedia(project: Project | null | undefined): ProjectMediaConfig {
  const raw = (project?.assets as { media?: unknown } | null | undefined)?.media;
  if (!raw || typeof raw !== "object") return { logo: null, screenshots: [] };
  const record = raw as { logo?: unknown; screenshots?: unknown };
  const validItem = (value: unknown, expectedKind?: ProjectMediaKind): ProjectMediaItem | null => {
    if (!value || typeof value !== "object") return null;
    const item = value as Partial<ProjectMediaItem>;
    if (!item.fileName || !isValidMediaFileName(item.fileName)) return null;
    const file = resolve(PROJECT_MEDIA_DIR, item.fileName);
    if (!existsSync(file)) return null;
    const kind: ProjectMediaKind = item.kind === "logo" || item.kind === "screenshot" ? item.kind : (expectedKind ?? "screenshot");
    return {
      id: item.id || item.fileName.replace(/\.[^.]+$/, ""),
      kind,
      fileName: item.fileName,
      mimeType: item.mimeType || mediaMimeType(item.fileName),
      width: typeof item.width === "number" ? item.width : undefined,
      height: typeof item.height === "number" ? item.height : undefined,
      sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : undefined,
      source: item.source === "upload" || item.source === "auto_capture" || item.source === "url" ? item.source : "upload",
      sourceUrl: typeof item.sourceUrl === "string" ? item.sourceUrl : null,
      label: typeof item.label === "string" ? item.label : undefined,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
    };
  };
  const logo = validItem(record.logo, "logo");
  const screenshots = Array.isArray(record.screenshots)
    ? record.screenshots.map((item) => validItem(item, "screenshot")).filter((item): item is ProjectMediaItem => Boolean(item)).slice(0, MAX_SCREENSHOTS)
    : [];
  return { logo, screenshots };
}

/** 从已打开落地页的 session（或临时打开的新 session）自动抓取方形 Logo、优先读取官网分享图（OG/Twitter）并截取官网首屏图。 */
export async function captureProjectMedia(
  url: string,
  options?: { session?: IBrowserSession; captureLogo?: boolean; captureScreenshot?: boolean; preferOgImage?: boolean },
): Promise<{ logo: ProjectMediaItem | null; screenshot: ProjectMediaItem | null; screenshots: ProjectMediaItem[]; ogImageUrl: string | null }> {
  const wantLogo = options?.captureLogo ?? true;
  const wantScreenshot = options?.captureScreenshot ?? true;
  const preferOgImage = options?.preferOgImage ?? true;
  const ownSession = !options?.session;
  const domain = accountDomain(url);
  const session = options?.session ?? (await browserManager.newSession([domain], { kind: "profile", label: domain, purpose: "项目素材抓取" }));

  try {
    if (ownSession) {
      await session.goto(url);
      await session.settle(1600);
    }

    const extracted = await session
      .evalString<{ logoCandidates: string[]; ogImageUrl: string | null }>(`(${EXTRACT_PAGE_IMAGES})()`)
      .catch(() => ({ logoCandidates: [] as string[], ogImageUrl: null as string | null }));

    const screenshots: ProjectMediaItem[] = [];
    let pageShot: ProjectMediaItem | null = null;
    if (wantScreenshot) {
      // 1. 优先读取网页自带的分享图（og:image / twitter:image），过滤过小的图标类占位图
      if (preferOgImage && extracted.ogImageUrl) {
        const ogMedia = await saveRemoteImageAsMedia(extracted.ogImageUrl, "screenshot", {
          source: "auto_capture",
          label: "官网分享图（OG）",
          padSquareLogo: false,
        }).catch(() => null);
        if (ogMedia) {
          const validSize = !ogMedia.width || !ogMedia.height || (ogMedia.width >= 320 && ogMedia.height >= 180);
          if (validSize) {
            screenshots.push(ogMedia);
          } else {
            try { unlinkSync(mediaFilePath(ogMedia.fileName)); } catch { /* ignore */ }
          }
        }
      }

      // 2. 自动截取官网首屏图（有分享图时作为第 2 张补充截图，无分享图时作为主截图）
      await session.evalString(`(() => { window.scrollTo({ top: 0, behavior: "instant" }); })()`).catch(() => undefined);
      await session.wait(400);
      const tmpShot = resolve(tmpdir(), `lb-proj-shot-${randomUUID()}.png`);
      try {
        await session.screenshot(tmpShot);
        if (existsSync(tmpShot) && statSync(tmpShot).size > 2000) {
          const shotBuf = readFileSync(tmpShot);
          const saved = await normalizeImageToDisk(shotBuf, { kind: "screenshot", mimeHint: "image/png" });
          pageShot = makeMediaItem("screenshot", saved, "auto_capture", {
            sourceUrl: screenshots.length === 0 ? (extracted.ogImageUrl ?? null) : null,
            label: "官网首页自动截图",
          });
          screenshots.push(pageShot);
        }
      } finally {
        try { if (existsSync(tmpShot)) unlinkSync(tmpShot); } catch { /* ignore */ }
      }
    }
    const screenshot = screenshots[0] ?? null;

    let logo: ProjectMediaItem | null = null;
    if (wantLogo) {
      const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
      const origin = (() => { try { return new URL(url).origin; } catch { return ""; } })();
      const candidates = [
        ...extracted.logoCandidates,
        ...(origin ? [`${origin}/apple-touch-icon.png`, `${origin}/favicon.png`, `${origin}/favicon.ico`] : []),
        ...(host ? [`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=256`] : []),
        ...(extracted.ogImageUrl ? [extracted.ogImageUrl] : []),
      ];
      const seenCandidates = new Set<string>();
      for (const candidate of candidates) {
        if (!candidate || seenCandidates.has(candidate)) continue;
        seenCandidates.add(candidate);
        try {
          if (/\.svg(\?|$)/i.test(candidate)) {
            const rasterized = await rasterizeViaPage(session, candidate);
            if (rasterized && rasterized.length > 200) {
              const saved = await normalizeImageToDisk(rasterized, { kind: "logo", mimeHint: "image/png", padSquareLogo: true });
              logo = makeMediaItem("logo", saved, "auto_capture", { sourceUrl: candidate, label: "官网自动抓取 Logo" });
              break;
            }
          }
          logo = await saveRemoteImageAsMedia(candidate, "logo", {
            source: "auto_capture",
            label: "官网自动抓取 Logo",
            padSquareLogo: true,
          });
          break;
        } catch {
          continue;
        }
      }
      // 最终兜底：若网站未配置任何 favicon / logo，用刚截好的官网首屏图（或分享图）生成 1:1 方形缩略图（用户随时可手动替换）
      const fallbackLogoSource = pageShot ?? screenshot;
      if (!logo && fallbackLogoSource) {
        try {
          const shotBuf = readFileSync(mediaFilePath(fallbackLogoSource.fileName));
          const saved = await normalizeImageToDisk(shotBuf, { kind: "logo", mimeHint: fallbackLogoSource.mimeType, padSquareLogo: true });
          logo = makeMediaItem("logo", saved, "auto_capture", {
            sourceUrl: fallbackLogoSource.sourceUrl ?? null,
            label: "由官网截图自动生成缩略图",
          });
        } catch { /* ignore */ }
      }
    }

    return { logo, screenshot, screenshots, ogImageUrl: extracted.ogImageUrl ?? null };
  } finally {
    if (ownSession) await session.close();
  }
}

/** 根据表单元素文本自动推断应该上传 logo 还是 screenshot。 */
export function inferMediaKind(fieldHint: string, alreadyUploadedLogo = false): ProjectMediaKind {
  const text = fieldHint.toLowerCase();
  if (/\b(logos?|icons?|avatars?|favicons?|badges?|thumbs?|thumbnails?|brand\s*marks?|app\s*icons?|square)\b|图标|头像|标志|缩略图/.test(text)) {
    return "logo";
  }
  if (/\b(screenshots?|screen\s*shots?|previews?|covers?|banners?|heroes?|hero|galler(?:y|ies)|media|features?|showcases?|demos?|photos?|pictures?|images?)\b|截图|封面|配图|展示图|横幅|预览/.test(text)) {
    return "screenshot";
  }
  return alreadyUploadedLogo ? "screenshot" : "logo";
}

const inflightEnsure = new Map<string, Promise<ProjectMediaConfig>>();

/**
 * 自动提交发外链时获取可上传的本地图片文件：
 * 1. 优先复用项目本地已保存的 Logo / 截图（用户可随时在项目管理中修改替换）；
 * 2. 若缺失，自动尝试下载旧 imageUrl 缓存或打开项目落地页自动抓取 Logo + 截取首页图，并回写项目资料以便后续复用与用户编辑。
 */
export async function ensureProjectMediaFile(
  store: LinkStore,
  project: Project,
  kind: ProjectMediaKind,
  index = 0,
): Promise<{ filePath: string; item: ProjectMediaItem; autoCaptured: boolean }> {
  const latest = store.getProject(project.id) ?? project;
  const current = readProjectMedia(latest);

  const pickExisting = (media: ProjectMediaConfig): ProjectMediaItem | null => {
    if (kind === "logo") return media.logo ?? null;
    const shots = media.screenshots ?? [];
    if (!shots.length) return null;
    return shots[Math.min(Math.max(0, index), shots.length - 1)] ?? shots[0] ?? null;
  };

  const existing = pickExisting(current);
  if (existing) {
    return { filePath: mediaFilePath(existing.fileName), item: existing, autoCaptured: false };
  }

  let task = inflightEnsure.get(latest.id);
  if (!task) {
    task = (async () => {
      const fresh = store.getProject(latest.id) ?? latest;
      const media = readProjectMedia(fresh);
      let nextLogo = media.logo ?? null;
      const nextShots = [...(media.screenshots ?? [])];
      let nextImageUrl = fresh.imageUrl;

      const captured = await captureProjectMedia(fresh.landingPageUrl, {
        captureLogo: !nextLogo,
        captureScreenshot: nextShots.length === 0,
      }).catch(() => ({ logo: null, screenshot: null, screenshots: [] as ProjectMediaItem[], ogImageUrl: null }));

      if (!nextLogo && captured.logo) nextLogo = captured.logo;
      if (nextShots.length === 0 && captured.screenshots.length > 0) nextShots.push(...captured.screenshots);

      // 若官网抓取仍缺某一项，但项目配置了旧版 imageUrl，则拉取并规范化补齐
      if ((!nextLogo || nextShots.length === 0) && fresh.imageUrl) {
        if (!nextLogo) {
          nextLogo = await saveRemoteImageAsMedia(fresh.imageUrl, "logo", {
            source: "url",
            label: "来自项目图片 URL",
            padSquareLogo: true,
          }).catch(() => null);
        }
        if (nextShots.length === 0) {
          const fromUrl = await saveRemoteImageAsMedia(fresh.imageUrl, "screenshot", {
            source: "url",
            label: "来自项目图片 URL",
            padSquareLogo: false,
          }).catch(() => null);
          if (fromUrl) nextShots.push(fromUrl);
        }
      }

      if (!nextImageUrl) {
        nextImageUrl = captured.ogImageUrl || nextLogo?.sourceUrl || nextShots[0]?.sourceUrl || null;
      }

      const nextMedia: ProjectMediaConfig = { logo: nextLogo, screenshots: nextShots.slice(0, MAX_SCREENSHOTS) };
      if (nextLogo || nextShots.length > 0) {
        store.saveProject(fresh.id, {
          imageUrl: nextImageUrl,
          assets: { ...(fresh.assets ?? {}), media: nextMedia },
        });
      }
      return nextMedia;
    })();
    inflightEnsure.set(latest.id, task);
    task.finally(() => inflightEnsure.delete(latest.id));
  }

  const updated = await task;
  const chosen = pickExisting(updated) ?? updated.logo ?? updated.screenshots?.[0] ?? null;
  if (!chosen) {
    throw new Error(`无法自动获取项目「${latest.name}」的图片素材，请在项目管理中手动上传 Logo 或截图`);
  }
  return { filePath: mediaFilePath(chosen.fileName), item: chosen, autoCaptured: true };
}
