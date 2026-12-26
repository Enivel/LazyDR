/**
 * inspector.ts — 方案编排器的会话层。
 *
 * 打开一个网址 → 拿一张当前截图 → 前端在图上框选目标 → 用同一张图做定位并试点击。
 * 关键点：模板和待匹配的帧来自同一帧，不存在跨设备倍率换算的误差。
 * 会话是临时的，最多保留 CONFIG.maxSessions 个，闲置超时自动关闭。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserManager } from "./browser.js";
import { locateOnFile, runClickScheme, type ClickScheme } from "./click-scheme.js";
import { dispatchSessionInput, type IBrowserSession } from "./ego-browser.js";

interface Inspector {
  id: string;
  session: IBrowserSession;
  url: string;
  framePath: string;
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  createdAt: number;
  lastUsedAt: number;
  /** 推流暂停到此时刻（输入期间让出通道） */
  streamMuteUntil?: number;
}

const CONFIG = { maxSessions: 4, idleMs: 10 * 60_000 };

const inspectors = new Map<string, Inspector>();

const readPngSize = (buf: Buffer): { width: number; height: number } | null =>
  buf.length >= 24 && buf[0] === 0x89 ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null;

export function sweepInspectors(): number {
  const now = Date.now();
  let closed = 0;
  for (const [id, item] of inspectors) {
    if (now - item.lastUsedAt > CONFIG.idleMs) {
      inspectors.delete(id);
      closed += 1;
      void item.session.close().catch(() => undefined);
    }
  }
  return closed;
}

export async function closeAllInspectors(): Promise<void> {
  const items = [...inspectors.values()];
  inspectors.clear();
  await Promise.all(items.map((item) => item.session.close().catch(() => undefined)));
}

async function capture(item: Inspector) {
  const dir = mkdtempSync(join(tmpdir(), "lb-inspector-"));
  const framePath = join(dir, "frame.png");
  await item.session.screenshot(framePath).catch(() => undefined);
  if (!existsSync(framePath)) throw new Error("截图失败");
  const size = readPngSize(readFileSync(framePath)) ?? { width: 0, height: 0 };
  const viewport = await item.session
    .evalString<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })")
    .catch(() => ({ width: size.width, height: size.height }));
  item.framePath = framePath;
  item.width = size.width;
  item.height = size.height;
  item.cssWidth = viewport.width || size.width;
  item.cssHeight = viewport.height || size.height;
  item.lastUsedAt = Date.now();
}

export async function openInspector(url: string): Promise<{ id: string; url: string; width: number; height: number; cssWidth: number; cssHeight: number }> {
  sweepInspectors();
  if (inspectors.size >= CONFIG.maxSessions) {
    const oldest = [...inspectors.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (oldest) {
      inspectors.delete(oldest.id);
      await oldest.session.close().catch(() => undefined);
    }
  }
  const host = new URL(url).hostname;
  const session = await browserManager.newSession([host], { kind: "inspector", label: host, purpose: "方案编排器" });
  const item: Inspector = {
    id: randomUUID(),
    session,
    url,
    framePath: "",
    width: 0,
    height: 0,
    cssWidth: 0,
    cssHeight: 0,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  try {
    await session.goto(url);
    await session.settle(900);
    await capture(item);
  } catch (err) {
    await session.close().catch(() => undefined);
    throw err;
  }
  inspectors.set(item.id, item);
  return { id: item.id, url, width: item.width, height: item.height, cssWidth: item.cssWidth, cssHeight: item.cssHeight };
}

function require(id: string): Inspector {
  const item = inspectors.get(id);
  if (!item) throw new Error("会话已过期，请重新打开网址");
  item.lastUsedAt = Date.now();
  return item;
}

/** 取一张最新的无损帧（裁模板用，必须是当前画面而不是打开时的旧图） */
export async function inspectorFrame(id: string): Promise<Buffer> {
  const item = require(id);
  await capture(item);
  if (!item.framePath || !existsSync(item.framePath)) throw new Error("没有可用截图");
  return readFileSync(item.framePath);
}

export function inspectorInfo(id: string) {
  const item = require(id);
  return { id: item.id, url: item.url, width: item.width, height: item.height, cssWidth: item.cssWidth, cssHeight: item.cssHeight };
}

export async function inspectorNavigate(id: string, url: string) {
  const item = require(id);
  await item.session.goto(url);
  await item.session.settle(900);
  await capture(item);
  item.url = url;
  return inspectorInfo(id);
}

export async function inspectorRefresh(id: string) {
  const item = require(id);
  await capture(item);
  return inspectorInfo(id);
}

/**
 * 用前端框选出来的模板在这一帧上试一次：定位 → 点击 → 重新截图。
 * 返回 afterPng（base64）让人直接看到点完的页面。
 */
export async function inspectorReplay(
  id: string,
  input: {
    anchorPng: string;
    secondaryPng?: string | null;
    successPng?: string | null;
    anchorDisappear?: boolean;
    targetDisappear?: boolean;
    roi?: { fromLeft: number; fromTop: number; width: number; height: number } | null;
    minScore?: number;
    offsetX?: number;
    offsetY?: number;
    click?: boolean;
  },
): Promise<{
  hit: boolean;
  clicked: boolean;
  verified: boolean | null;
  notes: string[];
  targetPoint: { x: number; y: number } | null;
  anchorBbox: { x: number; y: number; width: number; height: number } | null;
  targetBbox: { x: number; y: number; width: number; height: number } | null;
  engineMs: number;
  detail: string;
  afterPng: string;
}> {
  const item = require(id);
  const scheme: ClickScheme = {
    id: 0, name: "inspector", siteHost: null, projectId: null, matchKind: null, matchReason: null,
    anchorPng: input.anchorPng, anchorScale: item.cssWidth ? item.width / item.cssWidth : 1,
    secondaryPng: input.secondaryPng ?? null,
    successPng: input.successPng ?? null,
    anchorDisappear: input.anchorDisappear === true,
    targetDisappear: input.targetDisappear === true,
    roi: input.roi ?? null, minScore: input.minScore ?? 0.7,
    offsetX: input.offsetX ?? 0, offsetY: input.offsetY ?? 0, action: "click", enabled: true,
    createdAt: "", updatedAt: "", lastUsedAt: null, successCount: 0, failCount: 0,
  };
  const result = await runClickScheme(item.session, scheme);
  await item.session.wait(400);
  await capture(item);
  return {
    hit: result.hit,
    clicked: result.clicked,
    verified: result.verified,
    notes: result.notes,
    targetPoint: result.targetPoint,
    anchorBbox: result.anchorBbox,
    targetBbox: result.targetBbox,
    engineMs: result.engineMs,
    detail: result.detail,
    afterPng: readFileSync(item.framePath).toString("base64"),
  };
}

export async function closeInspector(id: string) {
  const item = inspectors.get(id);
  if (!item) return;
  inspectors.delete(id);
  await item.session.close().catch(() => undefined);
}

/** 实时画面的一帧（JPEG） */
/** 输入期间暂停推流：把 CDP 通道让给鼠标事件，停下来后自动恢复 */
export function muteStream(id: string, holdMs = 400) {
  const item = require(id);
  item.streamMuteUntil = Date.now() + holdMs;
}

export function isStreamMuted(id: string): boolean {
  try {
    const item = require(id);
    return Boolean(item.streamMuteUntil && Date.now() < item.streamMuteUntil);
  } catch {
    return false;
  }
}

export async function inspectorFrameJpeg(id: string, quality = 62): Promise<Buffer> {
  const item = require(id);
  if (!item.session.frameJpeg) throw new Error("当前驱动不支持实时画面");
  const buf = await item.session.frameJpeg(quality);
  if (!buf?.length) throw new Error("取帧失败");
  return buf;
}

/** 把前端的鼠标/键盘事件转发到会话页面 */
export async function inspectorInput(id: string, events: unknown[], pace = false) {
  muteStream(id, 400);
  const item = require(id);
  item.lastUsedAt = Date.now();
  return dispatchSessionInput(item.session, events, pace);
}

/** 调试用：在会话页面执行一段表达式（仅本机接口可调） */
export async function inspectorEval(id: string, expr: string) {
  const item = require(id);
  return item.session.evalString<unknown>(expr);
}

/** 调试用：取一次任务同款的页面快照（仅本机接口可调） */
export async function inspectorSnapshot(id: string, part?: string) {
  const item = require(id);
  if (part) {
    const s = item.session as unknown as { debugSnapshotPart?: (p: string) => Promise<unknown> };
    if (!s.debugSnapshotPart) throw new Error("当前浏览器驱动不支持");
    return { part, value: await s.debugSnapshotPart(part) };
  }
  const snap = await item.session.snapshot();
  return { url: snap.url, title: snap.title, captchas: snap.captchas ?? [], elements: snap.elements.length };
}

/** 调试用：执行一条原始 CDP 命令（仅本机接口可调） */
export async function inspectorCdp(id: string, method: string, params: Record<string, unknown> = {}) {
  const item = require(id);
  const s = item.session as unknown as { debugCdp?: (m: string, p: Record<string, unknown>) => Promise<unknown> };
  if (!s.debugCdp) throw new Error("当前浏览器驱动不支持");
  return s.debugCdp(method, params);
}

/** 调试用：用任务同款的坐标点击（带轨迹）点一次，用于在 Ego 里核对点击事件（仅本机接口可调） */
export async function inspectorPointerClick(id: string, x: number, y: number, wander = false) {
  const item = require(id);
  if (!item.session.pointerClick) throw new Error("当前浏览器驱动不支持坐标点击");
  return item.session.pointerClick(x, y, { button: "left", wander });
}

export interface VisualActionInput {
  mode: "step1" | "step2_only" | "step2_full" | "step3_only" | "act";
  anchorTemplateDataUrl?: string;
  anchorTemplateScale?: number;
  anchorMinScore?: number;
  secondaryTemplateDataUrl?: string;
  secondaryTemplateScale?: number;
  targetMinScore?: number;
  successTemplateDataUrl?: string;
  successTemplateScale?: number;
  successMinScore?: number;
  roi?: { fromLeft: number; fromTop: number; width: number; height: number };
  targetOffsetX?: number;
  targetOffsetY?: number;
  anchorDisappear?: boolean;
  targetDisappear?: boolean;
  successAppear?: boolean;
  verifyDelayMs?: number;
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
  verifyMaxRetries?: number;
}

const box = (b: { x: number; y: number; width: number; height: number } | null) => (b ? { x: b.x, y: b.y, width: b.width, height: b.height } : null);

/**
 * Demo 那套五个动作：单测图 1 / 单测图 2 / 测图 1+ROI+图 2 / 单测图 3 / 完整执行。
 * 返回值里的 bbox 全部是 CSS 坐标，前端直接画。
 */
export async function inspectorVisualAction(id: string, input: VisualActionInput) {
  const item = require(id);
  const startedAt = Date.now();

  const dir = mkdtempSync(join(tmpdir(), "lb-action-"));
  const framePath = join(dir, "frame.png");
  await item.session.screenshot(framePath);
  const size = readPngSize(readFileSync(framePath)) ?? { width: 0, height: 0 };
  const viewport = await item.session
    .evalString<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })")
    .catch(() => ({ width: size.width, height: size.height }));
  const frameScale = size.width && viewport.width ? size.width / viewport.width : 1;

  const score = (v: number | undefined, fallback = 0.72) => Math.max(0.3, Math.min(0.99, Number(v) || fallback));

  if (input.mode === "step2_only") {
    if (!input.secondaryTemplateDataUrl) throw new Error("请先放入图 2");
    const r = await locateOnFile(framePath, {
      anchorPng: input.secondaryTemplateDataUrl,
      anchorScale: input.secondaryTemplateScale ?? 1,
      secondaryPng: null, roi: null,
      minScore: score(input.targetMinScore), offsetX: 0, offsetY: 0,
    }, frameScale, { probeLowThreshold: true });
    return {
      ok: true, mode: input.mode, hit: r.hit, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
      anchorBbox: null, roiRect: null, targetBbox: box(r.anchorBbox ?? r.candidateBbox ?? null), targetPoint: r.targetPoint,
      bestScore: r.bestScore ?? null,
      detail: r.hit ? `图 2 全屏命中 → 中心 (${r.targetPoint?.x},${r.targetPoint?.y})` : r.detail,
    };
  }

  if (input.mode === "step3_only") {
    if (!input.successTemplateDataUrl) throw new Error("请先放入图 3");
    const r = await locateOnFile(framePath, {
      anchorPng: input.successTemplateDataUrl,
      anchorScale: input.successTemplateScale ?? 1,
      secondaryPng: null, roi: null,
      minScore: score(input.successMinScore, 0.75), offsetX: 0, offsetY: 0,
    }, frameScale, { probeLowThreshold: true });
    return {
      ok: true, mode: input.mode, hit: r.hit, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
      anchorBbox: null, roiRect: null, successBbox: box(r.anchorBbox), targetPoint: null, bestScore: r.bestScore ?? null,
      detail: r.hit ? "图 3 已出现" : "图 3 未出现",
    };
  }

  if (!input.anchorTemplateDataUrl) throw new Error("请先放入图 1");
  const useTarget = input.mode === "step2_full" || input.mode === "act";
  const r = await locateOnFile(framePath, {
    anchorPng: input.anchorTemplateDataUrl,
    anchorScale: input.anchorTemplateScale ?? 1,
    secondaryPng: useTarget ? input.secondaryTemplateDataUrl ?? null : null,
    roi: useTarget ? input.roi ?? null : null,
    minScore: score(input.anchorMinScore),
    offsetX: input.targetOffsetX ?? 0,
    offsetY: input.targetOffsetY ?? 0,
  }, frameScale, { probeLowThreshold: true });

  // 图 1 命中但图 2 没中时，回一次纯锚点定位，把锚点框和 ROI 框一起给前端，
  // 让人直接看出"是 ROI 框偏了还是图 2 本身认不出来"（和 Demo 的 probe1 行为一致）
  let anchorForDraw = r.anchorBbox;
  let hint = r.detail;
  if (!r.hit && useTarget && input.secondaryTemplateDataUrl) {
    const probe = await locateOnFile(framePath, {
      anchorPng: input.anchorTemplateDataUrl!,
      anchorScale: input.anchorTemplateScale ?? 1,
      secondaryPng: null, roi: null,
      minScore: score(input.anchorMinScore), offsetX: 0, offsetY: 0,
    }, frameScale);
    anchorForDraw = probe.anchorBbox;
    hint = probe.hit
      ? "图 1 已命中，但 ROI 内没找到图 2：看蓝框有没有套住目标，或调低图 2 阈值"
      : `图 1 未命中：${probe.detail}`;
  }

  const roiRect = anchorForDraw && input.roi
    ? {
        x: anchorForDraw.x + input.roi.fromLeft,
        y: anchorForDraw.y + input.roi.fromTop,
        width: input.roi.width,
        height: input.roi.height,
      }
    : null;

  if (input.mode === "act") {
    if (!r.hit || !r.targetPoint) {
      return {
        ok: true, mode: input.mode, hit: false, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
        anchorBbox: box(anchorForDraw), roiRect, targetBbox: box(r.targetBbox ?? r.candidateBbox ?? null), targetPoint: null,
        bestScore: r.bestScore ?? null, verifyResult: null, detail: hint,
      };
    }

    const clampN = (v: number | undefined, lo: number, hi: number, fallback: number) =>
      Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : fallback));
    const verifyDelay = clampN(input.verifyDelayMs, 0, 5000, 150);
    const verifyTimeout = clampN(input.verifyTimeoutMs, 200, 15000, 2500);
    const verifyInterval = clampN(input.verifyIntervalMs, 50, 1000, 200);
    const maxRetries = clampN(input.verifyMaxRetries, 0, 5, 1);
    // 三个条件互相独立，任一成立即通过：
    //   图 3 出现 / 图 1 消失 / 图 2 消失
    const wantSuccess = Boolean(input.successTemplateDataUrl) && input.successAppear !== false;
    const wantAnchorGone = input.anchorDisappear === true;
    const wantTargetGone = input.targetDisappear === true;
    const strictScore = Math.max(0.92, score(input.anchorMinScore));
    const notes: string[] = [];
    let passed = false;
    let attempts = 0;

    // 没配任何验收条件：只点一次，不做轮询也不重试
    if (!wantSuccess && !wantAnchorGone && !wantTargetGone) {
      muteStream(id, 400);
      await item.session.pointerClick!(r.targetPoint.x, r.targetPoint.y, { button: "left" });
      await item.session.wait(verifyDelay);
      return {
        ok: true, mode: input.mode, hit: true, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
        anchorBbox: box(anchorForDraw), roiRect, targetBbox: box(r.targetBbox), targetPoint: r.targetPoint,
        bestScore: null,
        verifyResult: { clicked: true, verified: null, attempts: 1, notes: ["未配置验收条件，仅执行点击"] },
        detail: `${hint} · 已点击（未配置验收条件）`,
      };
    }

    // 验收：按配置轮询三种条件（图 3 出现 / 图 1 消失 / 图 2 消失），任一成立即通过；
    // 超时后按配置重点击重试。
    while (attempts <= maxRetries && !passed) {
      attempts++;
      muteStream(id, 400);
      await item.session.pointerClick!(r.targetPoint.x, r.targetPoint.y, { button: "left" });
      await item.session.wait(verifyDelay);

      const deadline = Date.now() + verifyTimeout;
      while (Date.now() < deadline) {
        const probePath = join(dir, `verify-${attempts}.png`);
        await item.session.screenshot(probePath);
        const probeSize = readPngSize(readFileSync(probePath)) ?? { width: 0, height: 0 };
        const probeScale = probeSize.width && viewport.width ? probeSize.width / viewport.width : 1;

        if (wantSuccess) {
          const third = await locateOnFile(probePath, {
            anchorPng: input.successTemplateDataUrl!, anchorScale: input.successTemplateScale ?? 1,
            secondaryPng: null, roi: null, minScore: score(input.successMinScore, 0.75), offsetX: 0, offsetY: 0,
          }, probeScale);
          if (third.hit) { passed = true; notes.push(`第 ${attempts} 次点击后图 3 出现`); break; }
        }
        if (!passed && wantAnchorGone) {
          const still = await locateOnFile(probePath, {
            anchorPng: input.anchorTemplateDataUrl!, anchorScale: input.anchorTemplateScale ?? 1,
            secondaryPng: null, roi: null, minScore: strictScore, offsetX: 0, offsetY: 0,
          }, probeScale);
          if (!still.hit) { passed = true; notes.push(`第 ${attempts} 次点击后图 1 消失`); break; }
        }
        if (!passed && wantTargetGone && input.secondaryTemplateDataUrl) {
          const still = await locateOnFile(probePath, {
            anchorPng: input.secondaryTemplateDataUrl, anchorScale: input.secondaryTemplateScale ?? 1,
            secondaryPng: null, roi: null, minScore: strictScore, offsetX: 0, offsetY: 0,
          }, probeScale);
          if (!still.hit) { passed = true; notes.push(`第 ${attempts} 次点击后图 2 消失`); break; }
        }
        await item.session.wait(verifyInterval);
      }
      if (!passed) notes.push(`第 ${attempts} 次点击验收未通过`);
    }

    const configured = wantSuccess || wantAnchorGone || wantTargetGone;
    return {
      ok: true, mode: input.mode, hit: true, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
      anchorBbox: box(anchorForDraw), roiRect, targetBbox: box(r.targetBbox), targetPoint: r.targetPoint,
      bestScore: null,
      verifyResult: { clicked: true, verified: configured ? passed : null, attempts, notes },
      detail: `${hint} · ${notes.join("；") || "已点击"}`,
    };
  }

  return {
    ok: true, mode: input.mode, hit: r.hit, engineMs: r.engineMs, elapsedMs: Date.now() - startedAt,
    anchorBbox: box(anchorForDraw), roiRect, targetBbox: box(r.targetBbox ?? r.candidateBbox ?? null), targetPoint: r.targetPoint,
    bestScore: r.bestScore ?? null,
    detail: hint,
  };
}
