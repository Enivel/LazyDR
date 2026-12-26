/**
 * pointer-path.mjs — 指针路径引擎（MouseTrajectory.swift v2 的等价 JS 移植）
 *
 * 算法与 services/visual-anchor/Sources/VisualAnchorCore/MouseTrajectory.swift 一一对应：
 *   1. SplitMix64 可复现随机源（seeded）
 *   2. 菲茨定律时长：175 + 95*log2(1 + dist/40)，叠加三角分布单峰浮动，夹在 [195, 560]
 *   3. 长距离（>=160px）按概率产生真实惯性修正 + 回拉修正两段式
 *   4. 三次贝塞尔弧线（控制点随机偏移，15% 概率出 S 弯）
 *   5. 非对称最小抖动（minimum-jerk）速度曲线，起步利落 / 末端瞄准减速绵长
 *   6. 二阶低通惯性滤波手部微晃（低频平滑，非高频锯齿）
 *   7. 逐点节奏噪声 ±18~20%，模拟轮询采样抖动
 *   8. 点击节奏：落点微调、按前停顿、按压时长、连击间隔、按压漂移
 *
 * 纯 ESM，零依赖，Node 与浏览器通用（不触碰 DOM / Node API）。
 */

const U64 = (v) => BigInt.asUintN(64, v);

/** 未显式给 seed 时的随机种子：保证每次调用都是不同的一条轨迹 */
function randomSeed() {
  const hi = BigInt(Math.floor(Math.random() * 0xffffffff));
  const lo = BigInt(Math.floor(Math.random() * 0xffffffff));
  return U64((hi << 32n) ^ lo ^ (BigInt(Date.now()) << 16n));
}

export class SplitMix64 {
  constructor(seed) {
    let s = seed === undefined || seed === null ? randomSeed() : BigInt(seed);
    if (s === 0n) s = 0x9e3779b97f4a7c15n;
    this.state = U64(s);
  }

  nextUInt64() {
    this.state = U64(this.state + 0x9e3779b97f4a7c15n);
    let z = this.state;
    z = U64((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = U64((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return U64(z ^ (z >> 31n));
  }

  /** [0, 1) */
  nextUnit() {
    return Number(this.nextUInt64() >> 11n) * (1 / 9007199254740992);
  }

  range(low, high) {
    return low + (high - low) * this.nextUnit();
  }

  /** 标准正态 N(0,1)，Box-Muller */
  nextGaussian() {
    const u1 = Math.max(1e-12, this.nextUnit());
    const u2 = this.nextUnit();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  /** 三角分布逆变换采样：自然单峰节奏 */
  triangular(low, mode, high) {
    if (high <= low) return low;
    const m = Math.min(high, Math.max(low, mode));
    const u = this.nextUnit();
    const split = (m - low) / (high - low);
    if (u < split) return low + Math.sqrt(u * (high - low) * (m - low));
    return high - Math.sqrt((1 - u) * (high - low) * (high - m));
  }
}

const round = (v) => Math.round(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 单次点击的自然节奏参数 */
export function clickTiming({ baseHoldMs = 55, seed } = {}) {
  const rng = new SplitMix64(seed);

  const preClickPauseMs = round(rng.triangular(45, 76, 125));

  let holdMs;
  if (baseHoldMs <= 140) {
    const center = Math.max(48, baseHoldMs);
    const varied = center + rng.triangular(-16, 4, 28);
    holdMs = round(clamp(varied, 34, 145));
  } else {
    const factor = rng.triangular(0.9, 1.0, 1.12);
    const raw = baseHoldMs * factor;
    holdMs = round(clamp(raw, Math.max(120, baseHoldMs - 40), baseHoldMs + 60));
  }

  const interClickGapMs = round(rng.triangular(55, 82, 118));
  const postClickRestorePauseMs = round(rng.triangular(65, 92, 138));

  // 落点微调：二维高斯，限制在 2.6px 以内
  let lx = rng.nextGaussian() * 1.25;
  let ly = rng.nextGaussian() * 1.25;
  const lr = Math.hypot(lx, ly);
  if (lr > 2.6 && lr > 0) {
    lx *= 2.6 / lr;
    ly *= 2.6 / lr;
  }

  // 35% 概率按压瞬间手腕微漂移
  let pressDrift = { x: 0, y: 0 };
  if (rng.nextUnit() < 0.35) {
    const angle = rng.range(0, 2 * Math.PI);
    const mag = rng.range(0.2, 0.7);
    pressDrift = { x: Math.cos(angle) * mag, y: Math.sin(angle) * mag };
  }

  return {
    preClickPauseMs,
    holdMs,
    interClickGapMs,
    postClickRestorePauseMs,
    landingOffset: { x: lx, y: ly },
    pressDrift,
  };
}

/**
 * 生成从 from 到 to 的指针路径（v3）。
 *
 * 相对 v2 的差别（都是 audit 判出来的问题）：
 *   1. 时间戳带小数（不再 Math.round 到整数毫秒）
 *   2. 时长按对数正态抖动，试次间 CV ≈ 0.18（v2 只有 0.05，每个试次像模子刻的）
 *   3. 惯性修正概率由 Fitts 难度 IE = log2(2·距离/目标尺寸) 决定，越难越容易惯性修正
 *   4. 速度剖面由 1~3 段亚运动（submovement）叠加而成：主运动 + 后期修正，
 *      不再是干净的单峰钟形（那是机器特征最明显的一条）
 *
 * @param {{from:{x:number,y:number}, to:{x:number,y:number}, durationMs?:number,
 *          correctionChance?:number, targetSize?:number, seed?:number|bigint}} opts
 */
export function planPath({
  from,
  to,
  durationMs,
  correctionChance,
  targetSize = 40,
  seed,
  tremor = true,
} = {}) {
  if (!from || !to) throw new Error("planPath 需要 from / to");
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);

  if (dist < 2) {
    return [{ x: to.x, y: to.y, delayMs: 0, t: 0, v: 0 }];
  }

  const rng = new SplitMix64(seed);

  // —— 菲茨定律时长 + 对数正态试次抖动 ——
  let rawDuration;
  if (typeof durationMs === "number" && durationMs > 0) {
    rawDuration = durationMs;
  } else {
    const base = 175 + 95 * Math.log2(1 + dist / 40);
    // 形状与 Swift 一致，另叠一层试次间波动：同一段距离不会每次都同样久
    const trial = Math.exp(rng.nextGaussian() * 0.14);
    rawDuration = clamp(base * rng.triangular(0.88, 1.0, 1.14) * trial, 195, 620);
  }
  const totalMs = Math.max(80, rawDuration);

  // —— 惯性修正概率由运动难度决定 ——
  // 过冲概率随运动难度变化（越远/目标越小越容易走过头），而不是固定 0.45
  const ie = Math.log2((2 * dist) / Math.max(8, targetSize || 40));
  const pOver =
    typeof correctionChance === "number"
      ? clamp(correctionChance, 0, 1)
      : clamp(0.15 + 0.11 * (ie - 2), 0.15, 0.7);

  if (dist >= 160 && pOver > 0 && rng.nextUnit() < pOver) {
    const ux = dx / dist;
    const uy = dy / dist;
    const overDist = Math.min(16, Math.max(3.5, dist * rng.range(0.011, 0.030)));
    const angle = rng.triangular(-0.32, 0.0, 0.32);
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const ox = ux * ca - uy * sa;
    const oy = ux * sa + uy * ca;
    const overshootPoint = { x: to.x + ox * overDist, y: to.y + oy * overDist };

    const settleMs = rng.triangular(14, 30, 58);
    const correctMs = clamp(totalMs * rng.range(0.16, 0.26), 70, 150);
    const mainMs = Math.max(120, totalMs - settleMs - correctMs);

    const main = buildSegment({
      from,
      to: overshootPoint,
      durationMs: mainMs,
      minSteps: 18,
      arcScale: 1.0,
      swayScale: 1.0,
      finalDelayMs: settleMs,
      rng,
      tremor,
    });
    const corrective = buildSegment({
      from: overshootPoint,
      to,
      durationMs: correctMs,
      minSteps: 6,
      arcScale: 0.7,
      swayScale: 0.22,
      finalDelayMs: 0,
      rng,
      tremor,
    });
    return decorate(insertPauses([...main, ...corrective], rng, dist), from, to, dist);
  }

  const single = buildSegment({
    from,
    to,
    durationMs: totalMs,
    minSteps: 20,
    arcScale: 1.0,
    swayScale: 1.0,
    finalDelayMs: 0,
    rng,
    tremor,
  });
  return decorate(insertPauses(single, rng, dist), from, to, dist);
}

/**
 * 亚运动时间规整器：把归一化时间映射为"沿曲线推进比例"。
 * 1~3 段最小抖动子运动串起来，段间留极短停顿 —— 这样速度剖面天然有 1~3 个峰。
 */
function buildTimeWarp({ dist, rng }) {
  let n = 1;
  if (dist >= 180) {
    const r = rng.nextUnit();
    if (dist < 400) n = r < 0.55 ? 1 : 2;
    else n = r < 0.45 ? 2 : r < 0.85 ? 3 : 1;
  }

  const fracs = [];
  let rest = 1;
  for (let i = 0; i < n - 1; i++) {
    const f = rest * rng.range(0.52, 0.76);
    fracs.push(f);
    rest -= f;
  }
  fracs.push(rest);

  const raw = [];
  for (let i = 0; i < n; i++) {
    raw.push(i === 0 ? rng.range(0.52, 0.78) : rng.range(0.1, 0.3));
  }
  const sum = raw.reduce((a, b) => a + b, 0);
  const weights = raw.map((w) => w / sum);

  return { n, fracs, weights };
}

function warpProgress(tn, warp) {
  let acc = 0;
  let start = 0;
  for (let i = 0; i < warp.n; i++) {
    const f = warp.fracs[i];
    const rel = (tn - start) / Math.max(1e-6, f);
    if (rel <= 0) break;
    const u = Math.min(1, rel);
    const s = u * u * u * (10 + u * (-15 + 6 * u));
    acc += warp.weights[i] * s;
    start += f;
    if (rel < 1) break;
  }
  return Math.min(1, acc);
}

function buildSegment({ from, to, durationMs, minSteps, arcScale, swayScale, finalDelayMs, rng, tremor = true }) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.5) {
    return [{ x: to.x, y: to.y, delayMs: finalDelayMs }];
  }

  // 采样间隔：7.8~9.6ms 的轮询节奏，带小数（真机时间戳从不落在整数毫秒上）
  const pollingMs = rng.range(7.9, 9.4);
  const steps = Math.max(minSteps, Math.min(72, Math.round(durationMs / pollingMs)));

  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;
  const sign = rng.nextUnit() >= 0.5 ? 1.0 : -1.0;
  // 自然温和弧度：横向偏移 4.5%~11%，封顶 68px，避免每次大幅绕弯的演戏感
  const arc = Math.min(dist * rng.range(0.045, 0.11), 68) * arcScale * sign;

  const t1 = rng.range(0.22, 0.38);
  const o1 = arc * rng.range(0.75, 1.15);
  const p1 = { x: from.x + ux * (dist * t1) + nx * o1, y: from.y + uy * (dist * t1) + ny * o1 };

  const t2 = rng.range(0.62, 0.8);
  const o2 = rng.nextUnit() < 0.15 ? -arc * rng.range(0.08, 0.26) : arc * rng.range(0.35, 0.9);
  const p2 = { x: from.x + ux * (dist * t2) + nx * o2, y: from.y + uy * (dist * t2) + ny * o2 };

  const warp = buildTimeWarp({ dist, rng });
  const skew = rng.range(0.78, 0.88);

  const out = [];

  // 二阶低通惯性手部微晃（克制幅度，避免接近终点时摇摆跳格）
  let swayX = 0, swayY = 0, swayVX = 0, swayVY = 0;
  const maxSway = 1.8 * swayScale;

  // 8~12Hz 细微抖动量（随首尾速度归零包络自然收敛到 0，末端瞄准阶段不原地左右横跳）
  const tremorHz = rng.range(8.5, 11.5);
  const tremorPhase = rng.range(0, Math.PI * 2);
  const tremorAmp = rng.range(0.45, 0.95) * swayScale;

  // 采样时刻：先生成 AR(1) 相关的间隔序列，再整体归一化到 durationMs。
  // 直接"围绕理论时刻抖动"会天然产生负自相关（差分效应），那是另一种机器味。
  const rawGaps = [];
  let drift = 0;
  for (let i = 0; i < steps - 1; i++) {
    drift = 0.45 * drift + rng.nextGaussian() * 0.11;
    rawGaps.push(Math.max(0.25, 1 + drift));
  }
  const gapSum = rawGaps.reduce((a, b) => a + b, 0) || 1;
  const gapScale = (durationMs * 0.985) / gapSum;
  const times = [];
  let acc = 0;
  for (const g of rawGaps) {
    acc += g * gapScale;
    times.push(acc);
  }
  let tPrev = 0;

  for (let i = 1; i < steps; i++) {
    // 时间戳：围绕理论时刻做抖动（不逐点累加，否则漂移会让末段提前"撞线"，
    // 后面的点全部停在终点，速度曲线就会炸出一个假的末端脉冲）
    let tCur = times[i - 1] ?? tPrev;
    if (tCur <= tPrev) tCur = tPrev + 0.3;
    tPrev = tCur;
    const tn = tCur / durationMs;
    // warpProgress 内部已经是分段最小抖动，这里不能再套一层（会把亚运动峰抹平成一个钟形）
    const s = clamp(Math.pow(warpProgress(tn, warp), 1 / skew), 0, 1);
    const oms = 1 - s;

    const bx =
      oms * oms * oms * from.x +
      3 * oms * oms * s * p1.x +
      3 * oms * s * s * p2.x +
      s * s * s * to.x;
    const by =
      oms * oms * oms * from.y +
      3 * oms * oms * s * p1.y +
      3 * oms * s * s * p2.y +
      s * s * s * to.y;

    swayVX = 0.78 * swayVX + rng.nextGaussian() * 0.15 * swayScale;
    swayVY = 0.78 * swayVY + rng.nextGaussian() * 0.15 * swayScale;
    swayX = 0.9 * swayX + swayVX;
    swayY = 0.9 * swayY + swayVY;
    const mag = Math.hypot(swayX, swayY);
    if (mag > maxSway && mag > 0) {
      const k = maxSway / mag;
      swayX *= k;
      swayY *= k;
    }

    const env = Math.sin(Math.PI * tn);
    const envSq = env * env;
    const tre = tremor ? Math.sin(2 * Math.PI * tremorHz * (tCur / 1000) + tremorPhase) * tremorAmp * envSq : 0;

    out.push({
      x: bx + swayX * envSq + nx * tre,
      y: by + swayY * envSq + ny * tre,
      delayMs: i === 1 ? tCur : tCur - out[out.length - 1].tAcc,
      tAcc: tCur,
    });
  }

  // 末点必须走同一条时间线（s=1 → 恰好等于 to），
  // 不能"强行跳到终点"，否则最后一步位移/延迟比值会炸出一个假的末段尖峰。
  const tailDelay = Math.max(0, durationMs - tPrev);
  out.push({
    x: to.x,
    y: to.y,
    delayMs: tailDelay + finalDelayMs,
    tAcc: durationMs,
  });

  for (const p of out) delete p.tAcc;
  return out;
}

/**
 * 仅在长距离且已自然减速到波谷（亚运动衔接点）时插入一次短促瞄准停顿，
 * 严禁在高速滑行半途“带速急冻”再瞬移恢复原速。
 */
function insertPauses(path, rng, dist) {
  if (path.length < 18 || dist < 240) return path;
  if (rng.nextUnit() >= 0.35) return path;
  const lo = Math.floor(path.length * 0.62);
  const hi = Math.floor(path.length * 0.92);
  if (hi <= lo) return path;
  // 找后半程位移步幅最小（即已自然减速接近零速）的波谷点落停，保证物理连续
  let bestIdx = lo;
  let minStepSpeed = Infinity;
  for (let i = lo; i < hi; i++) {
    const prev = path[i - 1];
    const cur = path[i];
    const stepSpeed = Math.hypot(cur.x - prev.x, cur.y - prev.y) / Math.max(0.5, cur.delayMs || 8);
    if (stepSpeed < minStepSpeed) {
      minStepSpeed = stepSpeed;
      bestIdx = i;
    }
  }
  const p = path[bestIdx];
  if (!p.pauseMs) {
    p.pauseMs = Math.round(rng.triangular(42, 75, 135));
  }
  return path;
}

/** 补上 t（累计耗时 ms）与 v（瞬时速度 px/ms），便于可视化与检测指标核对 */
function decorate(path, from, to, dist) {
  let t = 0;
  let prev = from;
  for (const p of path) {
    t += (p.pauseMs ?? 0) + p.delayMs;
    const d = Math.hypot(p.x - prev.x, p.y - prev.y);
    p.t = t;
    p.v = p.delayMs > 0 ? d / p.delayMs : 0;
    // progress 是"沿主方向推进比例"，progressRaw 保留惯性修正（>1 表示越过终点）
    p.progressRaw = dist > 0 ? ((p.x - from.x) * (to.x - from.x) + (p.y - from.y) * (to.y - from.y)) / (dist * dist) : 1;
    p.progress = Math.max(0, Math.min(1, p.progressRaw));
    prev = p;
  }
  return path;
}

/** 轨迹统计：给验证脚本和前端面板共用 */
export function pathStats(path, { from, to } = {}) {
  if (!path || !path.length) return null;
  const delays = path.map((p) => p.delayMs).filter((d) => d > 0);
  const mean = delays.reduce((a, b) => a + b, 0) / Math.max(1, delays.length);
  const variance =
    delays.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, delays.length);

  const speeds = path.map((p) => p.v || 0);
  let peakIdx = 0;
  for (let i = 1; i < speeds.length; i++) if (speeds[i] > speeds[peakIdx]) peakIdx = i;
  const peakV = speeds[peakIdx];
  const peakAtProgress = path[peakIdx]?.progress ?? 0;

  // 相对直线的最大横向偏移
  let maxLateral = 0;
  if (from && to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const L = Math.hypot(dx, dy) || 1;
    for (const p of path) {
      const cross = Math.abs((p.x - from.x) * dy - (p.y - from.y) * dx) / L;
      if (cross > maxLateral) maxLateral = cross;
    }
  }

  // 方向反转次数（S 弯 / 修正段特征）
  let turns = 0;
  for (let i = 2; i < path.length; i++) {
    const ax = path[i - 1].x - path[i - 2].x;
    const ay = path[i - 1].y - path[i - 2].y;
    const bx = path[i].x - path[i - 1].x;
    const by = path[i].y - path[i - 1].y;
    if (ax * bx + ay * by < 0) turns++;
  }

  const last = path[path.length - 1];
  const landingError = to ? Math.hypot(last.x - to.x, last.y - to.y) : 0;

  const pausedMs = path.reduce((acc, p) => acc + (p.pauseMs || 0), 0);
  return {
    steps: path.length,
    // 移动耗时（不含停顿）；停顿单独统计，二者相加才是整段耗时
    durationMs: delays.reduce((a, b) => a + b, 0),
    pausedMs,
    totalMs: last.t ?? delays.reduce((a, b) => a + b, 0),
    meanStepMs: mean,
    stdStepMs: Math.sqrt(variance),
    peakVelocity: peakV,
    peakAtProgress,
    maxLateral,
    turns,
    landingError,
    totalDistance: path.reduce((acc, p, i) => {
      const prev = i === 0 ? from ?? p : path[i - 1];
      return acc + Math.hypot(p.x - prev.x, p.y - prev.y);
    }, 0),
  };
}

/**
 * 画圆：手绘圆不是等角速度 + 等半径。
 * 这里叠了四层真实特征：
 *   1. 角速度非均匀（起笔快、转弯处减速，AR(1) 节奏噪声）
 *   2. 半径缓慢漂移 + 起笔半径略扁（手腕支点效应）
 *   3. 收笔惯性修正：接近闭合时略微超出再回拉修正
 *   4. 8~12Hz 生理震颤
 *
 * @returns {{x:number,y:number,delayMs:number,t:number,v:number,theta:number}[]}
 */
export function circlePath({
  cx = 400,
  cy = 300,
  radius = 150,
  turns = 1,
  durationMs = 1600,
  hz = 60,
  seed,
} = {}) {
  const rng = new SplitMix64(seed);
  const dtBase = 1000 / hz;
  const steps = Math.max(24, Math.round(durationMs / dtBase));

  // 时间线：AR(1) 抖动后整体归一化，避免漂移
  const raw = [];
  let drift = 0;
  for (let i = 0; i < steps; i++) {
    drift = 0.42 * drift + rng.nextGaussian() * 0.12;
    raw.push(Math.max(0.3, 1 + drift));
  }
  const scale = durationMs / raw.reduce((a, b) => a + b, 0);
  const times = [];
  let acc = 0;
  for (const g of raw) {
    acc += g * scale;
    times.push(acc);
  }

  // 角速度：慢变调制 + 噪声，最后归一化到正好 turns 圈
  const omega = [];
  let acc2 = 0;
  for (let i = 1; i < steps; i++) {
    const tn = times[i] / durationMs;
    const mod = 1 + 0.28 * Math.sin(2 * Math.PI * 1.15 * tn + rng.range(0, 6.28)) + 0.12 * Math.sin(2 * Math.PI * 2.7 * tn);
    const w = Math.max(0.25, mod * (1 + rng.nextGaussian() * 0.06));
    omega.push(w);
    acc2 += w;
  }
  const thetaStep = (2 * Math.PI * turns) / acc2;

  const tremorHz = rng.range(8.5, 11.5);
  const tremorPhase = rng.range(0, 6.28);
  const radiusDriftPhase = rng.range(0, 6.28);
  const startFlatten = rng.range(0.94, 0.985); // 起笔略扁

  const pts = [];
  let theta = rng.range(-0.05, 0.05);

  // 起点
  {
    const r0 = radius * startFlatten - 2.2;
    pts.push({
      x: cx + Math.cos(theta) * r0,
      y: cy + Math.sin(theta) * r0,
      delayMs: 0,
      t: 0,
      v: 0,
      theta,
    });
  }

  for (let i = 1; i < steps; i++) {
    theta += omega[i - 1] * thetaStep;
    const tn = times[i] / durationMs;

    // 半径：慢漂移 + 收笔回环
    let r = radius * (1 + 0.028 * Math.sin(2 * Math.PI * 1.3 * tn + radiusDriftPhase));
    if (turns >= 0.98 && tn > 0.9) {
      // 收笔段：先轻微外扩（惯性修正），再收敛回起笔半径，做到笔画自然闭合且首尾对齐
      const closeIn = Math.min(1, (tn - 0.9) / 0.1);
      const ease = closeIn * closeIn * (3 - 2 * closeIn);
      const bulge = radius * 0.03 * Math.sin(Math.PI * closeIn);
      r = r * (1 - ease) + radius * startFlatten * ease + bulge;
    }
    r += Math.sin(2 * Math.PI * tremorHz * (times[i] / 1000) + tremorPhase) * 0.5;

    pts.push({
      x: cx + Math.cos(theta) * r,
      y: cy + Math.sin(theta) * r,
      delayMs: times[i] - times[i - 1],
      t: times[i],
      v: 0,
      theta,
    });
  }

  // 补速度字段
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    pts[i].v = pts[i].delayMs > 0 ? d / pts[i].delayMs : 0;
  }
  return pts;
}
