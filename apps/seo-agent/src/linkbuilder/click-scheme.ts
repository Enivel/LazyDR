/**
 * click-scheme.ts — 站点级「三步方案」的回放。
 *
 * 方案由三张图和若干开关构成，和演示台那套工作流一致：
 *   图 1：锚点（先确认页面处在预期状态）
 *   图 2：点击目标（在 ROI 里定位，命中后派发一次点击）
 *   图 3：点击后的成功态
 * 验收条件三者任一成立即算通过：图 3 出现 / 图 1 消失 / 图 2 消失。
 *
 * 这里不做任何页面性质判断，只负责「按配置定位、按配置点击、按配置验收」。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IBrowserSession } from "./ego-browser.js";

export const VA_BIN = process.env.VA_BIN
  || new URL("../../../../services/visual-anchor/.build/va", import.meta.url).pathname;

export type SchemeAction = "click" | "dblclick" | "drag";
export type SchemeRoi = { fromLeft: number; fromTop: number; width: number; height: number };

export interface ClickScheme {
  id: number;
  name: string;
  siteHost: string | null;
  projectId: string | null;
  matchKind: string | null;
  matchReason: string | null;
  /** 图 1：锚点 */
  anchorPng: string;
  anchorScale: number;
  /** 图 2：点击目标 */
  secondaryPng: string | null;
  roi: SchemeRoi | null;
  /** 图 3：成功态 */
  successPng: string | null;
  anchorDisappear: boolean;
  targetDisappear: boolean;
  minScore: number;
  offsetX: number;
  offsetY: number;
  action: SchemeAction;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  successCount: number;
  failCount: number;
}

export interface SchemeRunResult {
  hit: boolean;
  clicked: boolean;
  /** null = 没有配置验收条件，由调用方兜底判断 */
  verified: boolean | null;
  notes: string[];
  anchorBbox: { x: number; y: number; width: number; height: number } | null;
  targetBbox: { x: number; y: number; width: number; height: number } | null;
  targetPoint: { x: number; y: number } | null;
  engineMs: number;
  elapsedMs: number;
  detail: string;
}

type LocateInput = Pick<ClickScheme, "anchorPng" | "anchorScale" | "secondaryPng" | "roi" | "minScore" | "offsetX" | "offsetY">;

const readPngSize = (buf: Buffer): { width: number; height: number } | null =>
  buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    : null;

const decodePng = (dataUrl: string) => {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || "").trim());
  if (!match) throw new Error("模板图必须是 PNG 的 data URL");
  const buf = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
  const size = readPngSize(buf);
  if (!size || size.width < 4 || size.height < 4) throw new Error("模板图尺寸无效");
  return { buf, width: size.width, height: size.height };
};

const execFileAsync = (file: string, args: string[]) =>
  new Promise<{ output: string }>((resolve) => {
    execFile(file, args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ output: `${stdout ?? ""}\n${stderr ?? ""}`.trim() });
    });
  });

interface LocateOutcome {
  hit: boolean;
  bestScore?: number;
  candidateBbox?: { x: number; y: number; width: number; height: number } | null;
  anchorBbox: { x: number; y: number; width: number; height: number } | null;
  targetBbox: { x: number; y: number; width: number; height: number } | null;
  targetPoint: { x: number; y: number } | null;
  engineMs: number;
  detail: string;
}

/** 在一张已经落盘的帧上跑定位（图 1 锚点 → 图 2 目标 → 目标中心点） */
export async function locateOnFile(framePath: string, scheme: LocateInput, frameScale = 1, opts: { probeLowThreshold?: boolean } = {}): Promise<LocateOutcome> {
  if (!existsSync(VA_BIN)) throw new Error(`未找到定位核心：${VA_BIN}`);

  const dir = mkdtempSync(join(tmpdir(), "lb-locate-"));
  const anchorPath = join(dir, "anchor.png");
  const secondaryPath = join(dir, "secondary.png");
  const specPath = join(dir, "spec.json");

  const anchor = decodePng(scheme.anchorPng);
  writeFileSync(anchorPath, anchor.buf);
  let secondary: { buf: Buffer; width: number; height: number } | null = null;
  if (scheme.secondaryPng) {
    secondary = decodePng(scheme.secondaryPng);
    writeFileSync(secondaryPath, secondary.buf);
  }

  // 配了图 2 却没配 ROI 时，不能退化成 20×20 的小窗口去搜，那样必然不命中。
  // 这里按"全帧搜图 2"处理：先定位图 1，再单独全帧定位图 2。
  const hasRoi = Boolean(scheme.roi && scheme.roi.width > 8 && scheme.roi.height > 8);
  if (scheme.secondaryPng && !hasRoi) {
    const first = await locateOnFile(framePath, { ...scheme, secondaryPng: null, roi: null }, frameScale, { probeLowThreshold: true });
    if (!first.hit) return first;
    const second = await locateOnFile(framePath, {
      anchorPng: scheme.secondaryPng,
      anchorScale: scheme.anchorScale,
      secondaryPng: null,
      roi: null,
      minScore: scheme.minScore,
      offsetX: 0,
      offsetY: 0,
    }, frameScale, { probeLowThreshold: true });
    if (!second.hit) {
      return {
        hit: false,
        anchorBbox: first.anchorBbox,
        targetBbox: null,
        targetPoint: null,
        engineMs: first.engineMs + second.engineMs,
        detail: "图 1 已命中，但全帧都没找到图 2（未配置 ROI，按全帧搜索）",
      };
    }
    return {
      hit: true,
      anchorBbox: first.anchorBbox,
      targetBbox: second.anchorBbox,
      targetPoint: second.targetPoint,
      engineMs: first.engineMs + second.engineMs,
      detail: `图 1 (${first.anchorBbox?.x},${first.anchorBbox?.y}) · 图 2 全帧命中 (${second.anchorBbox?.x},${second.anchorBbox?.y})`,
    };
  }

  const roi = scheme.roi ?? { fromLeft: 0, fromTop: 0, width: 0, height: 0 };
  const minScore = Math.max(0.3, Math.min(0.99, scheme.minScore || 0.72));

  // 模板像素 → 当前帧像素的比值。模板和帧通常来自同一倍率（r=1）；
  // 换设备倍率时才需要按比例缩放 ROI 与模板。
  const baseScale = scheme.anchorScale || 1;
  const r = (frameScale || 1) / baseScale;
  const roiPx = {
    fromLeft: roi.fromLeft * r,
    fromTop: roi.fromTop * r,
    width: Math.max(20, roi.width * r),
    height: Math.max(20, roi.height * r),
  };

  const spec = {
    name: "lb-scheme",
    anchorMode: "template",
    anchorTemplate: anchorPath,
    anchorTemplateScale: r,
    anchorMinScore: minScore,
    anchorAllowInvert: false,
    color: { minRed: 0, maxRed: 255, minGreen: 0, maxGreen: 255, minBlue: 0, maxBlue: 255 },
    shape: {
      minWidth: 4, maxWidth: 8000, minHeight: 4, maxHeight: 8000,
      minArea: 16, maxArea: 64_000_000, minAspect: 0.02, maxAspect: 50, minFillRatio: 0.01, dilateIterations: 0,
    },
    // scaleWithAnchor 会按锚点高度再缩放一次 ROI，实测会把搜索区放大偏掉（0.89 → 0.57），这里关掉
    offset: {
      fromLeft: (secondary ? roiPx.fromLeft + roiPx.width / 2 : anchor.width / 2) + (secondary ? 0 : scheme.offsetX * r),
      fromTop: (secondary ? roiPx.fromTop + roiPx.height / 2 : anchor.height / 2) + (secondary ? 0 : scheme.offsetY * r),
      referenceAnchorHeight: anchor.height / (r || 1),
      targetSize: secondary
        ? Math.max(6, Math.min(secondary.width, secondary.height) / (r || 1))
        : Math.max(6, Math.min(anchor.width, anchor.height) / (r || 1)),
      scaleWithAnchor: false,
    },
    ...(secondary
      ? {
          secondary: {
            kind: "template",
            roi: roiPx,
            template: secondaryPath,
            templateScale: r,
            minScore,
            allowInvert: false,
            ...(scheme.offsetX ? { offsetX: scheme.offsetX * r } : {}),
            ...(scheme.offsetY ? { offsetY: scheme.offsetY * r } : {}),
          },
        }
      : {}),
  };
  writeFileSync(specPath, JSON.stringify(spec, null, 2));

  const { output } = await execFileAsync(VA_BIN, ["--spec", specPath, "--image", framePath, "--scale", "1", "--verbose"]);
  const bboxMatch = /命中 bbox=\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\)[^\n]*?→ 目标 \((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/.exec(output);
  if (!bboxMatch) {
    const engineMs = Number(/(\d+)ms/.exec(output)?.[1] ?? 0);
    const scored = /template=([\d.]+)</.exec(output);
    const bestScore = scored ? Number(scored[1]) : undefined;
    const line = (output.split("\n").find((l) => /无命中|未命中|无候选/.test(l)) ?? "未命中").trim();

    // 低阈值再探：告诉用户"差多少"，而不是只说未命中。逐档试到能命中为止。
    if (opts.probeLowThreshold) {
      for (const low of [0.6, 0.5]) {
        const probeSpec = { ...spec, anchorMinScore: low };
        writeFileSync(specPath, JSON.stringify(probeSpec, null, 2));
        const probe = await execFileAsync(VA_BIN, ["--spec", specPath, "--image", framePath, "--scale", "1", "--verbose"]);
        const probeMatch = /命中 bbox=\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\)[^\n]*?→ 目标 \((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/.exec(probe.output);
        if (!probeMatch) continue;
        const toCssLow = (v: string) => Math.round(Number(v) / (frameScale || 1));
        return {
          hit: false, anchorBbox: null, targetBbox: null, targetPoint: null,
          engineMs,
          bestScore: low,
          candidateBbox: { x: toCssLow(probeMatch[1]), y: toCssLow(probeMatch[2]), width: toCssLow(probeMatch[3]), height: toCssLow(probeMatch[4]) },
          detail: `阈值 ${scheme.minScore.toFixed(2)} 未命中；降到 ${low.toFixed(2)} 时在 (${toCssLow(probeMatch[1])},${toCssLow(probeMatch[2])}) 才有候选 —— 模板和当前画面差异偏大`,
        };
      }
      return {
        hit: false, anchorBbox: null, targetBbox: null, targetPoint: null,
        engineMs,
        bestScore: undefined,
        candidateBbox: null,
        detail: `阈值降到 0.50 也找不到：模板和当前画面基本不匹配（元素变了或框错了区域）`,
      };
    }
    return {
      hit: false, anchorBbox: null, targetBbox: null, targetPoint: null,
      engineMs,
      bestScore,
      candidateBbox: null,
      detail: bestScore ? `${line}（最接近相似度 ${bestScore.toFixed(2)}，低于阈值）` : line,
    };
  }
  const toCss = (v: string) => Math.round(Number(v) / (frameScale || 1));
  const anchorBbox = { x: toCss(bboxMatch[1]), y: toCss(bboxMatch[2]), width: toCss(bboxMatch[3]), height: toCss(bboxMatch[4]) };
  const anchorPoint = { x: toCss(bboxMatch[5]), y: toCss(bboxMatch[6]) };
  return {
    hit: true,
    anchorBbox,
    targetBbox: secondary ? anchorBbox : null,
    targetPoint: anchorPoint,
    engineMs: Number(/(\d+)ms/.exec(output)?.[1] ?? 0),
    detail: secondary
      ? `图 1 命中 (${anchorBbox.x},${anchorBbox.y} ${anchorBbox.width}×${anchorBbox.height}) → 目标 (${anchorPoint.x},${anchorPoint.y})`
      : `图 1 命中 (${anchorBbox.x},${anchorBbox.y} ${anchorBbox.width}×${anchorBbox.height})`,
  };
}

/** 截当前页再定位（会话场景用） */
export async function locateScheme(session: IBrowserSession, scheme: LocateInput) {
  const dir = mkdtempSync(join(tmpdir(), "lb-scheme-"));
  const framePath = join(dir, "frame.png");
  await session.screenshot(framePath);
  if (!existsSync(framePath)) throw new Error("截取当前页面失败");
  const frame = readPngSize(readFileSync(framePath));
  const viewport = await session
    .evalString<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })")
    .catch(() => ({ width: 0, height: 0 }));
  const frameScale = frame && viewport.width ? frame.width / viewport.width : 1;
  return locateOnFile(framePath, scheme, frameScale);
}

export type ClickPointResult = {
  clicked: boolean;
  /** 点击后 URL 或页面文本是否变化；无法判定时也是 false */
  changed: boolean;
  beforeUrl: string;
  afterUrl: string;
  elapsedMs: number;
  detail: string;
};

/**
 * 点击库的统一入口：**只接收一个坐标**，由它负责派发真鼠标点击 + 判断页面有没有变化。
 * 轨迹模拟、按下抬起都在 session.pointerClick 里，这里只管「点哪」和「点完有没有反应」。
 */
function snapshotCaptchaSignature(snap: Awaited<ReturnType<IBrowserSession["snapshot"]>> | null): string {
  if (!snap) return "";
  const caps = (snap.captchas ?? []).slice().sort().join(",");
  const checks = snap.elements
    .filter((e) => e.type === "checkbox" || e.type === "radio")
    .map((e) => `${e.ref}:${Boolean(e.checked)}`)
    .join(",");
  return `${caps}|${checks}|${snap.text}`;
}

/** 把一次坐标点击的轨迹回执写成一句日志（用来确认确实带轨迹移动，而不是瞬移点击） */
export function describePointerTrace(res: { points?: number; hz?: number; elapsedMs?: number; wander?: { legs: number; points: number; elapsedMs: number } | null } | null | undefined): string {
  if (!res) return "轨迹：未返回";
  const parts = [`轨迹 ${res.points ?? 0} 点`];
  if (res.hz) parts.push(`${Math.round(res.hz)}Hz`);
  if (res.wander) parts.push(`先闲逛 ${res.wander.legs} 段/${res.wander.points} 点/${res.wander.elapsedMs}ms`);
  if (res.elapsedMs) parts.push(`总耗时 ${Math.round(res.elapsedMs)}ms`);
  return parts.join("，");
}

export async function clickAtPoint(
  session: IBrowserSession,
  point: { x: number; y: number },
  options: { settleMs?: number; button?: "left" | "right" | "middle"; checkSubframes?: boolean; wander?: boolean; onTrace?: (detail: string) => void } = {},
): Promise<ClickPointResult> {
  const startedAt = Date.now();
  if (!session.pointerClick) throw new Error("当前浏览器驱动不支持坐标点击");
  const beforeUrl = await session.currentUrl().catch(() => "");
  const beforeText = await session.pageText().catch(() => "");
  const beforeSubSig = options.checkSubframes
    ? snapshotCaptchaSignature(await session.snapshot().catch(() => null))
    : "";
  // 挂一个观察器：URL/文本都没变、但确实发生了 DOM 变更或焦点转移时，也算"点到了"
  await session
    .evalString(`(() => {
      const describeActive = (el) => {
        if (!el) return "";
        if (el === document.body) return "BODY";
        if (el === document.documentElement) return "HTML";
        const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { top: 0, left: 0 };
        const cls = typeof el.className === "string" ? el.className.trim().slice(0, 24) : "";
        return el.tagName + "#" + (el.id || "") + "." + cls + "@" + Math.round(r.top) + "," + Math.round(r.left);
      };
      window.__lbDescribeActive = describeActive;
      window.__lbMut = 0;
      window.__lbActiveBefore = describeActive(document.activeElement);
      if (window.__lbObserver) { try { window.__lbObserver.disconnect(); } catch {} }
      window.__lbObserver = new MutationObserver((list) => { window.__lbMut += list.length; });
      window.__lbObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    })()`)
    .catch(() => undefined);
  const traced = await session.pointerClick(point.x, point.y, { button: options.button ?? "left", wander: options.wander });
  options.onTrace?.(describePointerTrace(traced));
  await session.wait(options.settleMs ?? 1400);
  const afterUrl = await session.currentUrl().catch(() => "");
  const afterText = await session.pageText().catch(() => "");
  const probe = await session
    .evalString<{ mut: number; active: string; before: string }>(`(() => ({
      mut: window.__lbMut || 0,
      active: typeof window.__lbDescribeActive === "function"
        ? window.__lbDescribeActive(document.activeElement)
        : ((document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || ""),
      before: window.__lbActiveBefore || "",
    }))()`)
    .catch(() => ({ mut: 0, active: "", before: "" }));
  const focusMoved = probe.active !== "" && !/^(BODY|HTML|MAIN|SECTION|ARTICLE)(?:#|$)/i.test(probe.active) && probe.active !== probe.before;
  let changed = afterUrl !== beforeUrl || afterText !== beforeText || probe.mut > 0 || focusMoved;
  let subframeChanged = false;
  if (!changed && options.checkSubframes) {
    const afterSubSig = snapshotCaptchaSignature(await session.snapshot().catch(() => null));
    if (afterSubSig && afterSubSig !== beforeSubSig) {
      changed = true;
      subframeChanged = true;
    }
  }
  return {
    clicked: true,
    changed,
    beforeUrl,
    afterUrl,
    elapsedMs: Date.now() - startedAt,
    detail:
      `点击 (${point.x.toFixed(0)},${point.y.toFixed(0)}) → ` +
      (changed
        ? `页面已变化（${afterUrl !== beforeUrl ? "URL" : afterText !== beforeText ? "文本" : subframeChanged ? "子框/验证状态" : focusMoved ? `焦点→${probe.active}` : `DOM 变更 ${probe.mut}`}）`
        : "页面无变化"),
  };
}

/**
 * 三步回放：定位 → 点击 → 验收。
 * 验收三个条件任一成立即通过；都没配时 verified = null。
 */
export async function runClickScheme(session: IBrowserSession, scheme: ClickScheme): Promise<SchemeRunResult> {
  const startedAt = Date.now();
  const loc = await locateScheme(session, scheme);
  if (!loc.hit || !loc.targetPoint) {
    return {
      hit: false, clicked: false, verified: null, notes: [],
      anchorBbox: null, targetBbox: null, targetPoint: null,
      engineMs: loc.engineMs, elapsedMs: Date.now() - startedAt, detail: loc.detail,
    };
  }
  const dragSession = session as IBrowserSession & {
    pointerAt?: { x: number; y: number } | null;
    lastPointer?: { x: number; y: number } | null;
    pointerDrag?: (
      from: { x: number; y: number },
      to: { x: number; y: number },
      options?: { button?: "left" | "right" | "middle" },
    ) => Promise<{ landedAt: { x: number; y: number }; points: number }>;
  };
  if (scheme.action === "drag" && dragSession.pointerDrag) {
    const from = dragSession.pointerAt ?? dragSession.lastPointer ?? {
      x: Math.max(2, loc.targetPoint.x - 120),
      y: loc.targetPoint.y,
    };
    await dragSession.pointerDrag(from, loc.targetPoint, { button: "left" });
  } else {
    // 统一走 clickAtPoint：坐标点击 + 页面变化判定都在库里
    await clickAtPoint(session, loc.targetPoint, { settleMs: 1200 });
  }

  const notes: string[] = [];
  // 消失判定要严：模板底色占比大时，宽松阈值会把"已经变了"误判成"还在"
  const strictScore = Math.max(0.92, scheme.minScore);
  let verified: boolean | null = null;

  if (scheme.successPng || scheme.anchorDisappear || scheme.targetDisappear) {
    verified = false;
    if (scheme.successPng) {
      const third = await locateScheme(session, {
        anchorPng: scheme.successPng, anchorScale: scheme.anchorScale,
        secondaryPng: null, roi: null, minScore: scheme.minScore, offsetX: 0, offsetY: 0,
      });
      if (third.hit) { verified = true; notes.push("图 3 已出现"); }
      else notes.push("图 3 未出现");
    }
    if (!verified && scheme.anchorDisappear) {
      const again = await locateScheme(session, {
        anchorPng: scheme.anchorPng, anchorScale: scheme.anchorScale,
        secondaryPng: null, roi: null, minScore: strictScore, offsetX: 0, offsetY: 0,
      });
      if (!again.hit) { verified = true; notes.push("图 1 已消失"); }
      else notes.push("图 1 仍在");
    }
    if (!verified && scheme.targetDisappear && scheme.secondaryPng) {
      const again = await locateScheme(session, {
        anchorPng: scheme.secondaryPng, anchorScale: scheme.anchorScale,
        secondaryPng: null, roi: null, minScore: strictScore, offsetX: 0, offsetY: 0,
      });
      if (!again.hit) { verified = true; notes.push("图 2 已消失"); }
      else notes.push("图 2 仍在");
    }
  }

  return {
    hit: true,
    clicked: true,
    verified,
    notes,
    anchorBbox: loc.anchorBbox,
    targetBbox: loc.targetBbox,
    targetPoint: loc.targetPoint,
    engineMs: loc.engineMs,
    elapsedMs: Date.now() - startedAt,
    detail: `${loc.detail} → 点击 (${loc.targetPoint.x},${loc.targetPoint.y})${notes.length ? ` · ${notes.join("；")}` : ""}`,
  };
}

/** 按站点 / 项目 / 提示类型筛出可用方案（越具体越优先） */
export function rankSchemes(
  schemes: ClickScheme[],
  input: { siteHost?: string | null; projectId?: string | null; kind?: string | null; reason?: string | null },
): ClickScheme[] {
  return schemes
    .filter((scheme) => scheme.enabled)
    .filter((scheme) => !scheme.siteHost || scheme.siteHost === input.siteHost)
    .filter((scheme) => !scheme.projectId || scheme.projectId === input.projectId)
    .filter((scheme) => !scheme.matchKind || scheme.matchKind === input.kind)
    .filter((scheme) => !scheme.matchReason || (input.reason ?? "").includes(scheme.matchReason))
    .sort((a, b) => {
      const score = (s: ClickScheme) =>
        (s.siteHost ? 4 : 0) + (s.projectId ? 2 : 0) + (s.matchKind ? 2 : 0) + (s.matchReason ? 1 : 0);
      return score(b) - score(a);
    });
}