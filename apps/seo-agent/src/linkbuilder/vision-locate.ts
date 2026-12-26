import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IBrowserSession } from "./browser.js";
import { clickAtPoint, describePointerTrace } from "./pointer-click.js";
import { callVisionBatchRatios, callVisionRatio, ModelUnavailableError, type ModelOptions } from "./model.js";

/**
 * 视觉定位：整屏截图 → 视觉模型给粗位置 → 裁局部放大 → 再给一次精确位置。
 *
 * 为什么是两级：单次整图的中位误差约 12px、尾部能到 80px（见 tools/vision-points 的基准），
 * 裁到 300×200 再放大 4 倍能把中位压到 1~2px。
 *
 * 为什么只要比例不要像素：视觉服务会先缩放图片再喂给模型，像素的参照系拿不到；
 * 比例与缩放无关，乘上视口 CSS 尺寸就是可以直接点的坐标（不需要 devicePixelRatio）。
 */

const SYSTEM_PROMPT =
  '只输出 JSON：{"found":true|false,"cx":<0~1>,"cy":<0~1>}。cx/cy 是目标中心相对本图宽高的比例。图里没有该目标时 found 为 false。不要解释。';

const BATCH_SYSTEM_PROMPT =
  '只输出 JSON：{"items":[{"index":0,"found":true|false,"cx":<0~1>,"cy":<0~1>},...]}。按输入序号逐项给出每个目标中心相对本图宽高的比例（0~1）；图里没有某目标时该项 found 为 false，cx/cy 填 0。不要解释。';

export type VisionLocateResult =
  | { hit: true; x: number; y: number; detail: string; coarse: { x: number; y: number } }
  | { hit: false; detail: string };

/** 从文件头读图片宽高（PNG / JPEG），失败返回 null。 */
function imagePixelSize(filePath: string): { width: number; height: number } | null {
  try {
    const buf = readFileSync(filePath);
    // PNG: 89 50 4E 47 ... IHDR 宽高在 16..24
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // JPEG: 扫描 SOFn 段
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        const length = buf.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + length;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 用 sips 从整图裁一块（坐标是**图片像素**，不是 CSS 像素）。macOS 之外返回 false。 */
function cropImage(srcPath: string, dstPath: string, rect: { x: number; y: number; width: number; height: number }): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "sips",
      [
        "--cropToHeightWidth", String(Math.round(rect.height)), String(Math.round(rect.width)),
        "--cropOffset", String(Math.round(rect.y)), String(Math.round(rect.x)),
        srcPath, "--out", dstPath,
      ],
      { stdio: "ignore", timeout: 10_000 },
    );
    return existsSync(dstPath);
  } catch {
    return false;
  }
}

/** 只在 macOS 上放大；其它平台直接用裁剪图（精度略降但不阻塞）。 */
function upscale(cropPath: string, zoomPath: string, width: number, factor: number): string {
  if (process.platform !== "darwin") return cropPath;
  try {
    execFileSync("sips", ["--resampleWidth", String(Math.round(width * factor)), cropPath, "--out", zoomPath], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return existsSync(zoomPath) ? zoomPath : cropPath;
  } catch {
    return cropPath;
  }
}

function singleTargetHint(target: string): string {
  return `图里有一个${target}。找出它，给出它**中心**的位置。如果图里根本没有这个目标，就返回 found=false。`;
}

async function safeVisionCall<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ModelUnavailableError) throw err;
    return null;
  }
}

async function refineTargetOnFrame(input: {
  fullPath: string;
  scale: number;
  dir: string;
  slot: string;
  target: string;
  coarse: { x: number; y: number };
  coarseCount: number;
  viewport: { width: number; height: number };
  samples: number;
  cropWidth: number;
  cropHeight: number;
  factor: number;
  timeoutMs: number;
  allowWideRetry: boolean;
  callSingle: typeof callVisionRatio;
  onUsage?: ModelOptions["onUsage"];
}): Promise<VisionLocateResult> {
  const {
    fullPath, scale, dir, slot, target, coarse, coarseCount, viewport,
    samples, cropWidth, cropHeight, factor, timeoutMs, allowWideRetry, callSingle, onUsage,
  } = input;
  const hint = singleTargetHint(target);
  const clip = {
    x: Math.max(0, Math.min(Math.max(0, viewport.width - cropWidth), coarse.x - cropWidth / 2)),
    y: Math.max(0, Math.min(Math.max(0, viewport.height - cropHeight), coarse.y - cropHeight / 2)),
    width: Math.min(cropWidth, viewport.width),
    height: Math.min(cropHeight, viewport.height),
  };
  const cropPath = join(dir, `crop-${slot}.png`);
  const cropped = cropImage(fullPath, cropPath, {
    x: clip.x * scale,
    y: clip.y * scale,
    width: clip.width * scale,
    height: clip.height * scale,
  });
  if (!cropped) {
    return { hit: true, x: coarse.x, y: coarse.y, coarse, detail: `局部裁剪不可用，用粗定位（采样 ${coarseCount} 次）` };
  }
  const finePath = upscale(cropPath, join(dir, `zoom-${slot}.png`), clip.width * scale, factor);

  const fineSamples: Array<{ nx: number; ny: number }> = [];
  let usedClip = clip;
  let usedPath = finePath;
  const fineBatch = await Promise.all(
    Array.from({ length: samples }, () =>
      safeVisionCall(() => callSingle(SYSTEM_PROMPT, hint, finePath, { timeoutMs, onUsage })),
    ),
  );
  for (const got of fineBatch) {
    if (!got || !got.found) continue;
    fineSamples.push({ nx: got.nx, ny: got.ny });
  }
  if (!fineSamples.length && allowWideRetry) {
    const wide = {
      x: Math.max(0, Math.min(Math.max(0, viewport.width - cropWidth * 2), coarse.x - cropWidth)),
      y: Math.max(0, Math.min(Math.max(0, viewport.height - cropHeight * 2), coarse.y - cropHeight)),
      width: Math.min(cropWidth * 2, viewport.width),
      height: Math.min(cropHeight * 2, viewport.height),
    };
    const wideCrop = join(dir, `crop2-${slot}.png`);
    if (cropImage(fullPath, wideCrop, { x: wide.x * scale, y: wide.y * scale, width: wide.width * scale, height: wide.height * scale })) {
      const wideZoom = upscale(wideCrop, join(dir, `zoom2-${slot}.png`), wide.width * scale, factor);
      const wideBatch = await Promise.all(
        Array.from({ length: samples }, () =>
          safeVisionCall(() => callSingle(SYSTEM_PROMPT, hint, wideZoom, { timeoutMs, onUsage })),
        ),
      );
      for (const got of wideBatch) {
        if (!got || !got.found) continue;
        fineSamples.push({ nx: got.nx, ny: got.ny });
      }
      usedClip = wide;
      usedPath = wideZoom;
    }
  }
  if (!fineSamples.length) {
    return { hit: true, x: coarse.x, y: coarse.y, coarse, detail: `精定位无有效返回，用粗定位（采样 ${coarseCount} 次）` };
  }

  const fine = {
    x: usedClip.x + median(fineSamples.map((p) => p.nx)) * usedClip.width,
    y: usedClip.y + median(fineSamples.map((p) => p.ny)) * usedClip.height,
  };
  return {
    hit: true,
    x: fine.x,
    y: fine.y,
    coarse,
    detail:
      `两级定位 · 粗 (${coarse.x.toFixed(0)},${coarse.y.toFixed(0)}) → 精 (${fine.x.toFixed(0)},${fine.y.toFixed(0)})` +
      ` · 采样 ${coarseCount}/${fineSamples.length} · 放大 ${usedPath === cropPath ? "无" : `${factor}x`}` +
      (usedClip === clip ? "" : ` · 放宽窗口重试`),
  };
}

/**
 * 单帧多目标批量视觉定位：
 * 1. 只截 1 张全屏图 full.png（或直接复用传入的 framePath）；
 * 2. 1 次批量请求返回全部目标的粗坐标 {"items":[{"index":0,"found":true,"cx":...,"cy":...}, ...]}；
 * 3. 本地用 sips 从同一张 full.png 各自裁出 300×200 小块，并用 Promise.all 并发精定位（默认 samples=1, timeoutMs=12000）。
 */
export async function locateBatchByVision(input: {
  session?: IBrowserSession;
  /** 可选：直接复用现成全屏截图路径，省掉重复截屏 */
  framePath?: string;
  targets: string[];
  viewport: { width: number; height: number };
  samples?: number;
  cropWidth?: number;
  cropHeight?: number;
  upscaleFactor?: number;
  timeoutMs?: number;
  onUsage?: ModelOptions["onUsage"];
  callBatchRatio?: typeof callVisionBatchRatios;
  callSingleRatio?: typeof callVisionRatio;
}): Promise<VisionLocateResult[]> {
  const { targets, viewport, onUsage } = input;
  if (!targets.length) return [];
  const samples = Math.max(1, input.samples ?? 1);
  const cropWidth = input.cropWidth ?? 300;
  const cropHeight = input.cropHeight ?? 200;
  const factor = input.upscaleFactor ?? 4;
  const timeoutMs = input.timeoutMs ?? 12_000;
  const callBatch = input.callBatchRatio ?? callVisionBatchRatios;
  const callSingle = input.callSingleRatio ?? callVisionRatio;

  const dir = mkdtempSync(join(tmpdir(), "lb-vision-"));
  try {
    let fullPath: string;
    if (input.framePath) {
      if (!existsSync(input.framePath)) {
        return targets.map(() => ({ hit: false as const, detail: "截图文件不存在" }));
      }
      fullPath = input.framePath;
    } else {
      if (!input.session) {
        return targets.map(() => ({ hit: false as const, detail: "缺少浏览器会话或现成截图路径" }));
      }
      fullPath = join(dir, "full.png");
      await input.session.screenshot(fullPath);
      if (!existsSync(fullPath)) {
        return targets.map(() => ({ hit: false as const, detail: "截图失败" }));
      }
    }

    const batchPrompt = [
      `请在图中依次找出以下 ${targets.length} 个目标各自的**中心**位置（找不到某项则该项 found=false）：`,
      ...targets.map((t, i) => `[${i}] ${t}`),
    ].join("\n");

    const coarseBatches = await Promise.all(
      Array.from({ length: samples }, () =>
        safeVisionCall(() => callBatch(BATCH_SYSTEM_PROMPT, batchPrompt, fullPath, targets.length, { timeoutMs, onUsage })),
      ),
    );

    const perTargetSamples: Array<Array<{ nx: number; ny: number }>> = Array.from({ length: targets.length }, () => []);
    const perTargetNotFound: number[] = Array.from({ length: targets.length }, () => 0);
    for (const batch of coarseBatches) {
      if (!batch) continue;
      for (let i = 0; i < targets.length; i++) {
        const item = batch[i];
        if (!item) continue;
        if (!item.found) {
          perTargetNotFound[i]++;
          continue;
        }
        perTargetSamples[i].push({ nx: item.nx, ny: item.ny });
      }
    }

    // 截图是设备像素，clip 是 CSS 像素：整批只读 1 次图片头信息
    const imageSize = imagePixelSize(fullPath);
    const scale = imageSize && viewport.width ? imageSize.width / viewport.width : 1;

    return await Promise.all(
      targets.map(async (target, i): Promise<VisionLocateResult> => {
        const samplesForTarget = perTargetSamples[i];
        if (!samplesForTarget.length) {
          return {
            hit: false,
            detail: perTargetNotFound[i] ? "视觉模型说图里没有该目标" : "视觉调用无有效返回",
          };
        }
        const coarse = {
          x: median(samplesForTarget.map((p) => p.nx)) * viewport.width,
          y: median(samplesForTarget.map((p) => p.ny)) * viewport.height,
        };
        return refineTargetOnFrame({
          fullPath,
          scale,
          dir,
          slot: String(i),
          target,
          coarse,
          coarseCount: samplesForTarget.length,
          viewport,
          samples,
          cropWidth,
          cropHeight,
          factor,
          timeoutMs,
          allowWideRetry: false,
          callSingle,
          onUsage,
        });
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function locateByVision(input: {
  session?: IBrowserSession;
  /** 可选：直接传入现成截图路径，避免重复截屏 */
  framePath?: string;
  /** 目标的中文描述，直接进提示词 */
  target: string;
  viewport: { width: number; height: number };
  samples?: number;
  cropWidth?: number;
  cropHeight?: number;
  upscaleFactor?: number;
  timeoutMs?: number;
  onUsage?: ModelOptions["onUsage"];
  callSingleRatio?: typeof callVisionRatio;
}): Promise<VisionLocateResult> {
  const { session, target, viewport, onUsage } = input;
  const samples = Math.max(1, input.samples ?? 1);
  const cropWidth = input.cropWidth ?? 300;
  const cropHeight = input.cropHeight ?? 200;
  const factor = input.upscaleFactor ?? 4;
  const timeoutMs = input.timeoutMs ?? 12_000;
  const callSingle = input.callSingleRatio ?? callVisionRatio;
  const hint = singleTargetHint(target);

  const dir = mkdtempSync(join(tmpdir(), "lb-vision-"));
  try {
    let fullPath: string;
    if (input.framePath) {
      if (!existsSync(input.framePath)) return { hit: false, detail: "截图文件不存在" };
      fullPath = input.framePath;
    } else {
      if (!session) return { hit: false, detail: "缺少浏览器会话或现成截图路径" };
      fullPath = join(dir, "full.png");
      await session.screenshot(fullPath);
      if (!existsSync(fullPath)) return { hit: false, detail: "截图失败" };
    }

    const coarseBatch = await Promise.all(
      Array.from({ length: samples }, () =>
        safeVisionCall(() => callSingle(SYSTEM_PROMPT, hint, fullPath, { timeoutMs, onUsage })),
      ),
    );
    const coarseSamples: Array<{ nx: number; ny: number }> = [];
    let notFound = 0;
    for (const got of coarseBatch) {
      if (!got) continue;
      if (!got.found) { notFound++; continue; }
      coarseSamples.push({ nx: got.nx, ny: got.ny });
    }
    if (!coarseSamples.length) {
      return { hit: false, detail: notFound ? "视觉模型说图里没有该目标" : "视觉调用无有效返回" };
    }
    const coarse = {
      x: median(coarseSamples.map((p) => p.nx)) * viewport.width,
      y: median(coarseSamples.map((p) => p.ny)) * viewport.height,
    };

    const imageSize = imagePixelSize(fullPath);
    const scale = imageSize && viewport.width ? imageSize.width / viewport.width : 1;
    return await refineTargetOnFrame({
      fullPath,
      scale,
      dir,
      slot: "single",
      target,
      coarse,
      coarseCount: coarseSamples.length,
      viewport,
      samples,
      cropWidth,
      cropHeight,
      factor,
      timeoutMs,
      allowWideRetry: true,
      callSingle,
      onUsage,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export type VisionClickResult =
  | { hit: true; x: number; y: number; coarse?: { x: number; y: number }; changed: boolean; skippedDuplicate?: boolean; attempts: number; detail: string }
  | { hit: false; detail: string; attempts: number; lastPoint?: { x: number; y: number }; coarse?: { x: number; y: number } };

/**
 * 「看图定位 + 点下去」的完整一步，供 Agent 直接调用。
 *
 * 做法：定位（两级）→ 把坐标交给点击库 `clickAtPoint` 派发 → 看页面有没有变化。
 * 没变化就换一句更明确的措辞再来一次（实测：把「不是旁边的文字标签」写进去，
 * 宫格表单的命中率从 2/5 提到 5/5）。
 */
export async function clickByVision(input: {
  session: IBrowserSession;
  target: string;
  viewport: { width: number; height: number };
  attempts?: number;
  /** 图片挑战点选模式：一旦定位到目标坐标仅派发 1 次点击即返回，避免在同一图片格重复点击取消选中态 */
  singleClickOnLocate?: boolean;
  /** 当前题图已点选过的坐标集合：若新定位点与已点坐标距离 < 24px，不重复派发鼠标点击以防取消已有勾选 */
  skipPoints?: Array<{ x: number; y: number }>;
  /** 不直奔目标：先在页面上闲逛、到附近停一下再点（人机验证框用） */
  wander?: boolean;
  /** 点完后的安静等待（Cloudflare 验证框用）：给了就不做子框快照比对，由它判断是否放行 */
  quietAfterClick?: (session: IBrowserSession, startUrl: string) => Promise<boolean>;
  onLog?: (message: string, level?: "info" | "warn") => void;
  onUsage?: ModelOptions["onUsage"];
}): Promise<VisionClickResult> {
  const { session, target, viewport, singleClickOnLocate, skipPoints, wander, quietAfterClick, onLog, onUsage } = input;
  const attempts = Math.max(1, input.attempts ?? 3);
  // 第 2 次起追加排除措辞：模型很容易吸附到相邻的标签文字或外层容器上
  const variants = [
    target,
    `${target}。注意：不是它上方或旁边的文字标签/标题，也不是把控件包住的那一圈容器，要的是控件本体。`,
    `${target}。要定位的是那个**可以直接点击或打字的区域本身**——输入框的空白框体、按钮的按钮体、复选框的小方块；点上面的文字或点容器边缘都不算。`,
  ];

  let last: string = "未执行";
  let lastPoint: { x: number; y: number } | undefined;
  let lastCoarse: { x: number; y: number } | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const hint = variants[Math.min(attempt - 1, variants.length - 1)];
    const located = await locateByVision({ session, target: hint, viewport, onUsage });
    if (!located.hit) {
      last = located.detail;
      onLog?.(`视觉定位未命中（第 ${attempt} 次）：${located.detail}`, "warn");
      if (/没有该目标|无有效返回/.test(located.detail)) {
        return { hit: false, detail: located.detail, attempts: attempt, lastPoint, coarse: lastCoarse };
      }
      continue;
    }
    lastPoint = { x: located.x, y: located.y };
    lastCoarse = located.coarse;
    onLog?.(`视觉定位（第 ${attempt} 次）：${located.detail}`, "info");
    if (singleClickOnLocate) {
      if (!session.pointerClick) {
        return { hit: false, detail: "当前浏览器驱动不支持坐标点击", attempts: attempt, lastPoint, coarse: lastCoarse };
      }
      if (skipPoints?.some((p) => Math.hypot(p.x - located.x, p.y - located.y) < 24)) {
        const dupDetail = `跳过重复点击 (${located.x.toFixed(0)},${located.y.toFixed(0)})（该位置刚已点选，保护已有勾选态）`;
        onLog?.(dupDetail, "info");
        return {
          hit: true,
          x: located.x,
          y: located.y,
          coarse: located.coarse,
          changed: false,
          skippedDuplicate: true,
          attempts: attempt,
          detail: `${located.detail}｜${dupDetail}`,
        };
      }
      const traced = await session.pointerClick(located.x, located.y, { button: "left", wander });
      await session.wait(700);
      const clickDetail = `点击 (${located.x.toFixed(0)},${located.y.toFixed(0)})（${describePointerTrace(traced)}）`;
      onLog?.(clickDetail, "info");
      return {
        hit: true,
        x: located.x,
        y: located.y,
        coarse: located.coarse,
        changed: true,
        attempts: attempt,
        detail: `${located.detail}｜${clickDetail}`,
      };
    }
    let traceDetail = "";
    if (quietAfterClick && session.pointerClick) {
      // Cloudflare：只点一次，点完安静等待，不取快照、不装观察器
      const startUrl = await session.currentUrl().catch(() => "");
      const traced = await session.pointerClick(located.x, located.y, { button: "left", wander });
      const passed = await quietAfterClick(session, startUrl);
      const detail = `点击 (${located.x.toFixed(0)},${located.y.toFixed(0)}) → ${passed ? "已放行" : "仍在验证页"}（${describePointerTrace(traced)}）`;
      onLog?.(detail, passed ? "info" : "warn");
      return { hit: true, x: located.x, y: located.y, coarse: located.coarse, changed: passed, attempts: attempt, detail: `${located.detail}｜${detail}` };
    }
    const clicked = await clickAtPoint(session, { x: located.x, y: located.y }, { settleMs: 2200, checkSubframes: true, wander, onTrace: (d) => { traceDetail = d; } });
    onLog?.(traceDetail ? `${clicked.detail}（${traceDetail}）` : clicked.detail, clicked.changed ? "info" : "warn");
    if (clicked.changed) {
      return { hit: true, x: located.x, y: located.y, coarse: located.coarse, changed: true, attempts: attempt, detail: `${located.detail}｜${clicked.detail}` };
    }
    last = clicked.detail;
  }
  return { hit: false, detail: `点了但页面没变化：${last}`, attempts, lastPoint, coarse: lastCoarse };
}
