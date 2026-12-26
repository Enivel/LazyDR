/**
 * input-dispatch.mjs — 把 pointer-path 规划好的路径通过 CDP 派发到目标页面。
 *
 * 宿主（ego-browser / Playwright / Puppeteer）只要有 `page.cdp(method, params)` 就能用。
 * 走的是 Input.dispatchMouseEvent（浏览器内核输入管），目标页拿到 isTrusted=true 的内核事件，
 * 与页面里 dispatchEvent 造出来的合成事件是两回事。
 *
 * 关于采样率：轨迹本身按 7.8~9.6ms（≈120Hz 级别的轮询节奏）生成点，
 * 但真正能跑多快取决于宿主到内核的往返开销（ego 桥实测 ~24ms/次）。
 * 所以 sendPath 会先探测一次 RTT，若 RTT 大于目标间隔，就按比例抽稀并等比例拉长每点延迟，
 * 保证「总时长不变、曲线形状与速度剖面不变、采样间隔贴近宿主真实能力」，
 * 而不是硬塞导致既有 2ms 又有 78ms 的burst抖动（那种反而更像脚本）。
 */

import { planPath, clickTiming, circlePath, pathStats, SplitMix64 } from "./pointer-path.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 高精度等待，压掉 Node 定时器 1~2ms 粗粒度 */
async function preciseSleep(ms) {
  if (ms <= 0) return;
  const target = performance.now() + ms;
  for (;;) {
    const left = target - performance.now();
    if (left <= 0.2) return;
    await sleep(left > 4 ? left - 1.5 : 0);
  }
}

function requireCdp(page) {
  if (!page || typeof page.cdp !== "function") {
    throw new Error("page 需要提供 cdp(method, params) —— ego-browser 原生支持，Playwright 需包一层适配");
  }
}

const sendMove = (page, p, buttons) =>
  page.cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    // 整数坐标：小数坐标会让 PointerEvent.clientX 出现 -0.40625 这类真鼠标在 1x 屏上不会有的值，
    // 且按下位置（整数）与最后一次移动位置对不上
    x: Math.round(p.x),
    y: Math.round(p.y),
    buttons,
    ...(buttons ? { force: 0.5 } : {}),
  });

/**
 * 回放一条轨迹。
 *
 * 两种模式：
 *   - `serial`（默认保守）：逐点 await，简单可预测，但受宿主往返硬限制（ego 桥 24ms@空闲、300ms@高负载）。
 *   - `pipeline`（"通道全留给输入"）：不 await，按绝对时间线把点一次推出去，只保留有限在途数。
 *     实测 `page.cdp` 不 await 时调用本身耗时 0.00ms（消息进队列即返回），
 *     所以发送间隔不再被 RTT 卡住，能真正跑到 ~60Hz（16.7ms）甚至更高。
 *     前提是宿主那侧别再抢同一条通道（例如 MJPEG 截屏），否则队列会积压、到达时刻被挤成 burst。
 *
 * @param {object} page
 * @param {Array<{x:number,y:number,delayMs:number}>} path
 * @param {{buttons?:number, onProgress?:Function, autoAdapt?:boolean, rttMs?:number,
 *          budgetMs?:number, mode?:'serial'|'pipeline', inFlight?:number,
 *          pauseCapture?:Function, resumeCapture?:Function}} [opts]
 */
export async function sendPath(page, path, opts = {}) {
  requireCdp(page);
  const {
    buttons = 0,
    onProgress,
    autoAdapt = true,
    rttMs,
    budgetMs = 0,
    mode = opts.mode || "serial",
    inFlight = 12,
    pauseCapture,
    resumeCapture,
  } = opts;
  if (!path || !path.length) return { dispatched: 0, decimation: 1, rttMs: 0, elapsedMs: 0, effectiveHz: 0 };

  // —— 通道独占：回放期间暂停宿主的截屏/推流，别和我们抢同一条 CDP 连接 ——
  if (typeof pauseCapture === "function") await pauseCapture();
  const t0 = performance.now();

  // 往返开销探测：3 次取中位数（首次调用含冷启动，单次采样会把 RTT 高估好几倍）
  let measuredRtt = rttMs;
  if (!measuredRtt) {
    // 用一次不产生输入事件的往返来估算（不移动鼠标、不往页面塞重复点）
    const probes = [];
    for (let i = 0; i < 2; i++) {
      const s = performance.now();
      await page.cdp("Runtime.evaluate", { expression: "1", returnByValue: true }).catch(() => undefined);
      probes.push(performance.now() - s);
    }
    probes.sort((a, b) => a - b);
    measuredRtt = Math.max(0.5, probes[0] ?? 1);
  }

  // 抽稀：pipeline 模式下发送本身几乎零成本，只有 serial 才需要为 RTT 让步
  const delays = path.map((p) => p.delayMs).filter((d) => d > 0);
  const meanDelay = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : measuredRtt;
  const maxK = Math.max(1, Math.floor(path.length / 24));
  let k = 1;
  if (autoAdapt && mode === "serial") {
    const byRate = measuredRtt > meanDelay * 1.15 ? Math.ceil(measuredRtt / meanDelay) : 1;
    const byBudget = budgetMs > 0 ? Math.ceil((measuredRtt * path.length) / budgetMs) : 1;
    k = Math.min(maxK, Math.max(1, byRate, byBudget));
  } else if (autoAdapt && mode === "pipeline" && budgetMs > 0) {
    const byBudget = Math.ceil((Math.max(meanDelay, 1) * path.length) / budgetMs);
    k = Math.min(maxK, Math.max(1, byBudget));
  }

  const pts = [];
  let lastKept = false;
  for (let i = 1; i < path.length; i++) {
    const p = path[i];
    const keep = k === 1 || i % k === 0;
    if (keep) {
      pts.push({ ...p, delayMs: p.delayMs * k });
      lastKept = i === path.length - 1;
    } else if (p.pauseMs > 0) {
      // 抽稀不能把停顿抽没：挂到上一个保留点上，否则停顿直接消失
      if (pts.length) pts[pts.length - 1].pauseMs = (pts[pts.length - 1].pauseMs || 0) + p.pauseMs;
      else { pts.push({ ...p, delayMs: p.delayMs * k }); lastKept = i === path.length - 1; }
    }
  }
  const last = path[path.length - 1];
  // 注意：pts 里是拷贝，不能用引用比较判断"末点是否已在列表里"，否则会重复发一个末点
  if (!lastKept) pts.push({ ...last, delayMs: 0 });

  const schedule = [0];
  for (let i = 0; i < pts.length; i++) schedule.push(schedule[i] + (pts[i].delayMs || 0));
  const plannedMs = schedule[schedule.length - 1];
  // 20ms 内完成发送的点合并成一批（浏览器按帧合并输入，没必要一个一个挤）
  void plannedMs;

  const pending = [];
  const sentAt = [];

  // 停顿必须真的留出空洞：发送本身有耗时，队列经常是落后的，
  // 如果停顿只是"排进时间线"，就会被欠账吃掉。这里停顿后把后续时间线整体后移。
  let lastSend = 0;
  if (mode === "pipeline") {
    // 单调时间线：每次只在前一个到期时刻上加间隔，不用墙钟反复对齐，
    // 避免"醒早了→补发→再醒早"的抖动。落后时用最小间隔兜住，不做补帧式连发。
    let dueAt = t0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const minGap = Math.min(9, Math.max(3, (p.delayMs || 0) * 0.4));
      dueAt = Math.max(dueAt + (p.delayMs || 0), lastSend + minGap);
      const wait = dueAt - performance.now();
      if (wait > 0) await preciseSleep(wait);
      lastSend = performance.now();
      sentAt.push(lastSend - t0);
      // 关键：不 await。消息进 CDP 队列即返回，发送节奏由上面的时间线控制。
      pending.push(sendMove(page, p, buttons).catch(() => {}));
      if (typeof onProgress === "function") onProgress(p, i, pts.length);
      if (pending.length >= inFlight) await pending.shift();
      if (p.pauseMs > 0) {
        // 停顿必须真的留出空洞：
        // 先把在途请求排空，否则浏览器会继续消费积压队列，把停顿从页面侧抹平
        if (pending.length) await Promise.all(pending.splice(0));
        await preciseSleep(p.pauseMs);
        dueAt += p.pauseMs;
        lastSend = performance.now();
      }
    }
    await Promise.all(pending);
  } else {
    let planned = schedule[1] ?? 0;
    for (let i = 0; i < pts.length; i++) {
      const wait = t0 + planned + slack - performance.now();
      if (wait > 0) await preciseSleep(wait);
      await sendMove(page, pts[i], buttons);
      sentAt.push(performance.now() - t0);
      if (typeof onProgress === "function") onProgress(pts[i], i, pts.length);
      if (pts[i].pauseMs > 0) {
        await preciseSleep(pts[i].pauseMs);
        slack += pts[i].pauseMs;
      }
      planned = schedule[i + 2] ?? planned + (pts[i].delayMs || 0);
    }
  }

  const elapsedMs = performance.now() - t0;
  if (typeof resumeCapture === "function") await resumeCapture();

  const sendGaps = [];
  for (let i = 1; i < sentAt.length; i++) sendGaps.push(sentAt[i] - sentAt[i - 1]);
  const sendGapSorted = [...sendGaps].sort((a, b) => a - b);
  const dispatched = pts.length + 1;

  return {
    mode,
    dispatched,
    decimation: k,
    rttMs: Number(measuredRtt.toFixed(2)),
    elapsedMs: Number(elapsedMs.toFixed(1)),
    effectiveHz: Number(((dispatched * 1000) / Math.max(1, elapsedMs)).toFixed(1)),
    sendGapMedianMs: sendGapSorted.length ? Number(sendGapSorted[Math.floor(sendGapSorted.length / 2)].toFixed(2)) : 0,
    pausesSent: pts.filter((p) => p.pauseMs > 0).map((p) => p.pauseMs),
    sendGaps: sendGaps.map((g) => Number(g.toFixed(1))),
  };
}

/**
 * 点击：弧线移动（含概率惯性修正回拉）+ 落点微调 → 按前停顿 → 自然按压 → 抬指 → 收尾停顿。
 */
export async function clickAt(page, target, opts = {}) {
  requireCdp(page);
  const {
    from,
    button = "left",
    seed,
    correctionChance = 0.25,
    landingOffset = true,
    speed = 1,
    mode = "serial",
    inFlight = 12,
    pauseCapture,
    resumeCapture,
  } = opts;

  // 没给起点时随机挑一个"手可能所在的位置"：距离 150~620px、方向随机，
  // 而不是永远从目标的左上 180,-120 出发（那样每次形状都一样）
  const start = from ?? (() => {
    const dist = 60 + Math.random() * 200;
    const angle = Math.random() * Math.PI * 2;
    return {
      x: Math.max(6, target.x + Math.cos(angle) * dist),
      y: Math.max(6, target.y + Math.sin(angle) * dist),
    };
  })();
  const timing = clickTiming({ seed });
  const dest = landingOffset
    ? { x: target.x + timing.landingOffset.x, y: target.y + timing.landingOffset.y }
    : target;

  // 可选「闲逛」：不直奔目标。先在页面上漫无目的地划 1~2 段，再移到目标附近停一下，最后才过去点。
  // 用于人机验证框这类会审视鼠标行为的控件；普通点击默认不开启。
  const wanderLegs = [];
  let approachFrom = start;
  if (opts.wander) {
    const vp = opts.viewport ?? (await page.evaluate("({ w: innerWidth, h: innerHeight })").then((v) => (v && v.w ? { width: v.w, height: v.h } : null)).catch(() => null)) ?? { width: 1280, height: 800 };
    const clampX = (x) => Math.min(vp.width - 8, Math.max(8, x));
    const clampY = (y) => Math.min(vp.height - 8, Math.max(8, y));
    const waypoints = [];
    const roam = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < roam; i++) {
      waypoints.push({ x: clampX(vp.width * (0.15 + Math.random() * 0.7)), y: clampY(vp.height * (0.15 + Math.random() * 0.7)), dwell: 120 + Math.random() * 380 });
    }
    // 目标附近：距离 35~110px、方向随机，像人先把鼠标带到这一块再瞄准
    const nearDist = 35 + Math.random() * 75;
    const nearAngle = Math.random() * Math.PI * 2;
    waypoints.push({ x: clampX(target.x + Math.cos(nearAngle) * nearDist), y: clampY(target.y + Math.sin(nearAngle) * nearDist), dwell: 250 + Math.random() * 550 });
    let cur = start;
    for (const wp of waypoints) {
      const legPath = planPath({ from: cur, to: { x: wp.x, y: wp.y }, correctionChance: 0.1, targetSize: 80 });
      if (speed !== 1) for (const p of legPath) p.delayMs = Math.max(0.2, p.delayMs / speed);
      wanderLegs.push({ path: legPath, dwell: wp.dwell });
      cur = { x: wp.x, y: wp.y };
    }
    approachFrom = cur;
  }

  const path = planPath({
    from: approachFrom,
    to: dest,
    seed,
    correctionChance,
    targetSize: opts.targetSize ?? 40,
  });
  if (speed !== 1) for (const p of path) p.delayMs = Math.max(0.2, p.delayMs / speed);

  // 整个点击周期都独占通道：移动 → 停顿 → 按下 → 按住 → 抬起 → 收尾
  if (typeof pauseCapture === "function") await pauseCapture();
  let move;
  let wanderPoints = 0;
  let wanderMs = 0;
  try {
    await sendMove(page, start, 0).catch(() => {});
    for (const leg of wanderLegs) {
      const legMove = await sendPath(page, leg.path, { budgetMs: 0, mode, inFlight });
      wanderPoints += leg.path.length;
      wanderMs += (legMove?.elapsedMs ?? 0) + leg.dwell;
      await preciseSleep(leg.dwell);
    }
    move = await sendPath(page, path, { budgetMs: opts.budgetMs ?? 0, mode, inFlight });
  } catch (err) {
    if (typeof resumeCapture === "function") await resumeCapture();
    throw err;
  }

  await preciseSleep(timing.preClickPauseMs);

  const pressX = Math.round(dest.x + timing.pressDrift.x);
  const pressY = Math.round(dest.y + timing.pressDrift.y);

  await page.cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: pressX,
    y: pressY,
    button,
    buttons: button === "right" ? 2 : button === "middle" ? 4 : 1,
    clickCount: 1,
    // 真鼠标按下时 Chrome 给 PointerEvent.pressure=0.5；CDP 不传 force 时为 0，是典型的模拟点击特征
    force: 0.5,
  });

  await preciseSleep(timing.holdMs);

  await page.cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: pressX,
    y: pressY,
    button,
    buttons: 0,
    clickCount: 1,
  });

  await preciseSleep(timing.postClickRestorePauseMs);
  if (typeof resumeCapture === "function") await resumeCapture();

  return {
    path,
    stats: pathStats(path, { from: start, to: dest }),
    timing,
    move,
    totalElapsedMs: Number((move.elapsedMs + timing.preClickPauseMs + timing.holdMs + timing.postClickRestorePauseMs + wanderMs).toFixed(1)),
    wander: opts.wander ? { legs: wanderLegs.length, points: wanderPoints, elapsedMs: Math.round(wanderMs) } : null,
    landedAt: { x: pressX, y: pressY },
    target,
  };
}

/** 自然拖拽：接近 → 按下 → 沿弧线拖动（buttons=1）→ 抬指 */
export async function dragTo(page, start, end, opts = {}) {
  requireCdp(page);
  const { seed, correctionChance = 0.18, speed = 1 } = opts;

  const approach = planPath({
    from: { x: Math.max(2, start.x - 140), y: Math.max(2, start.y - 90) },
    to: start,
    seed,
    correctionChance: 0.25,
  });
  const approachRun = await sendPath(page, approach);

  const timing = clickTiming({ seed });
  await preciseSleep(timing.preClickPauseMs);
  await page.cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: Math.round(start.x),
    y: Math.round(start.y),
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await preciseSleep(timing.holdMs);

  const drag = planPath({ from: start, to: end, seed, correctionChance });
  if (speed !== 1) for (const p of drag) p.delayMs = Math.max(1, Math.round(p.delayMs / speed));
  const dragRun = await sendPath(page, drag, { buttons: 1 });

  await preciseSleep(timing.postClickRestorePauseMs * 0.6);
  await page.cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: Math.round(end.x),
    y: Math.round(end.y),
    button: "left",
    buttons: 0,
    clickCount: 1,
  });

  return { approach, drag, approachRun, dragRun, timing, stats: pathStats(drag, { from: start, to: end }) };
}

/** 自然输入：逐字符 insertText，间隔三角分布，句读处与偶发"想一下"更长停顿 */
export async function typeText(page, text, opts = {}) {
  requireCdp(page);
  const { seed } = opts;
  const rng = new SplitMix64(seed);
  const chars = [...String(text)];
  const t0 = performance.now();
  for (const ch of chars) {
    await page.cdp("Input.insertText", { text: ch });
    let gap = rng.triangular(48, 92, 210);
    if (/[，。！？,.!?；;：:]/.test(ch)) gap += rng.triangular(120, 210, 420);
    else if (/\s/.test(ch)) gap += rng.triangular(10, 40, 90);
    if (rng.nextUnit() < 0.06) gap += rng.triangular(200, 420, 900);
    await preciseSleep(gap);
  }
  return { chars: chars.length, elapsedMs: Number((performance.now() - t0).toFixed(1)) };
}

/**
 * 画圆：按下 → 沿自然圆弧拖动（buttons=1）→ 抬起。
 * 默认走 pipeline（通道全留给输入），可以在画的过程中暂停宿主截屏，
 * 效果就是：网页镜像停住不动，而原生窗口里以 ~60Hz 流畅画圆。
 */
export async function drawCircle(page, opts = {}) {
  requireCdp(page);
  const {
    cx = 400,
    cy = 300,
    radius = 150,
    turns = 1,
    durationMs = 1600,
    seed,
    mode = "pipeline",
    inFlight = 16,
    pauseCapture,
    resumeCapture,
  } = opts;

  const path = circlePath({ cx, cy, radius, turns, durationMs, seed });
  if (typeof pauseCapture === "function") await pauseCapture();

  try {
    const start = path[0];
    await page.cdp("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(start.x),
      y: Math.round(start.y),
      buttons: 0,
    });
    await page.cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: Math.round(start.x),
      y: Math.round(start.y),
      button: "left",
      buttons: 1,
      clickCount: 1,
    });

    offsetTimeline(path);
    const run = await sendPath(page, path, { buttons: 1, mode, inFlight, autoAdapt: false });

    const end = path[path.length - 1];
    await page.cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: Math.round(end.x),
      y: Math.round(end.y),
      button: "left",
      buttons: 0,
      clickCount: 1,
    });

    return { path, run, points: path.length, hz: run.effectiveHz, durationMs: run.elapsedMs };
  } finally {
    if (typeof resumeCapture === "function") await resumeCapture();
  }
}

/** path 的时间是"自起点累计"，sendPath 需要逐点 delayMs；这里保留首点延迟为 0 并重算相对差值 */
function offsetTimeline(path) {
  let prev = 0;
  for (const p of path) {
    const t = p.t ?? prev;
    p.delayMs = Math.max(0, t - prev);
    prev = t;
  }
  path[0].delayMs = 0;
}
