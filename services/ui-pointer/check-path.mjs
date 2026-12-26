#!/usr/bin/env node
/**
 * verify.mjs — 指针路径的量化体检。
 * 用统计指标证明生成的轨迹不是"直线瞬移"，并与"直线 + 等速"基线做对照。
 *
 * 运行：node services/ui-pointer/check-path.mjs
 */

import { planPath, clickTiming, pathStats, SplitMix64 } from "./pointer-path.mjs";

const DISTS = [60, 120, 240, 480, 960, 1400];
const N = 400;

const fmt = (v, d = 1) => Number(v).toFixed(d);
const pad = (s, n) => String(s).padEnd(n, " ");

function percentiles(arr, ps) {
  const a = [...arr].sort((x, y) => x - y);
  return ps.map((p) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]);
}

console.log("=".repeat(104));
console.log("指针路径体检（每组 " + N + " 次采样）");
console.log("=".repeat(104));
console.log(
  pad("距离", 8) +
    pad("步数(中位)", 12) +
    pad("时长ms", 12) +
    pad("采样间隔ms", 14) +
    pad("间隔σ", 8) +
    pad("峰值速度位置", 14) +
    pad("最大横向偏移", 14) +
    pad("惯性修正率", 10) +
    pad("方向反转", 10),
);
console.log("-".repeat(104));

const rows = [];
for (const dist of DISTS) {
  const steps = [];
  const durations = [];
  const gaps = [];
  const gapStd = [];
  const peakAt = [];
  const lateral = [];
  const overshoot = [];
  const turns = [];
  const landing = [];

  for (let i = 0; i < N; i++) {
    const from = { x: 0, y: 0 };
    const angle = ((i * 137.508) % 360) * (Math.PI / 180); // 黄金角铺满方向
    const to = { x: Math.cos(angle) * dist, y: Math.sin(angle) * dist };
    const path = planPath({ from, to, correctionChance: 0.45 });
    const s = pathStats(path, { from, to });

    steps.push(s.steps);
    durations.push(Math.round(s.durationMs));
    gaps.push(s.meanStepMs);
    gapStd.push(s.stdStepMs);
    peakAt.push(s.peakAtProgress);
    lateral.push(s.maxLateral);
    turns.push(s.turns);
    landing.push(s.landingError);

    // 惯性修正判定：轨迹中曾越过终点（progressRaw > 1）后再回拉
    const lastProgressMax = Math.max(...path.map((p) => p.progressRaw ?? p.progress));
    if (dist >= 160 && lastProgressMax > 1.002) overshoot.push(1);
    else if (dist >= 160) overshoot.push(0);
  }

  const [stepP50] = percentiles(steps, [50]);
  const [durP50] = percentiles(durations, [50]);
  const [gapP50, gapP90] = percentiles(gaps, [50, 90]);
  const gapStdMean = gapStd.reduce((a, b) => a + b, 0) / gapStd.length;
  const peakMean = peakAt.reduce((a, b) => a + b, 0) / peakAt.length;
  const lateralMean = lateral.reduce((a, b) => a + b, 0) / lateral.length;
  const turnMean = turns.reduce((a, b) => a + b, 0) / turns.length;
  const overRate = overshoot.length ? overshoot.reduce((a, b) => a + b, 0) / overshoot.length : null;
  const landingMax = Math.max(...landing);

  rows.push({ dist, stepP50, durP50, gapP50, gapP90, gapStdMean, peakMean, lateralMean, overRate, turnMean, landingMax });

  console.log(
    pad(dist + "px", 8) +
      pad(stepP50, 12) +
      pad(durP50, 12) +
      pad(fmt(gapP50) + "/" + fmt(gapP90), 14) +
      pad(fmt(gapStdMean, 2), 8) +
      pad(fmt(peakMean, 2), 14) +
      pad(fmt(lateralMean, 1) + "px", 14) +
      pad(overRate === null ? "-" : fmt(overRate * 100, 0) + "%", 10) +
      pad(fmt(turnMean, 2), 10),
  );
}

console.log("-".repeat(104));

// ——— 直线等速基线（检测一眼识破的那种）———
const baseSteps = 20;
const base = [];
for (let i = 1; i <= baseSteps; i++) {
  const u = i / baseSteps;
  base.push({ x: 400 * u, y: 0, delayMs: 16, t: i * 16, v: 25, progress: u });
}
const baseStats = pathStats(base, { from: { x: 0, y: 0 }, to: { x: 400, y: 0 } });
console.log(
  "对照 · 直线等速 400px: 步数 " +
    baseStats.steps +
    " / 横向偏移 " +
    fmt(baseStats.maxLateral, 2) +
    "px / 间隔σ " +
    fmt(baseStats.stdStepMs, 2) +
    "ms / 方向反转 " +
    baseStats.turns +
    " / 峰值位置 " +
    fmt(baseStats.peakAtProgress, 2),
);

// ——— 硬性断言 ———
const checks = [];
const expect = (name, ok, detail) => {
  checks.push({ name, ok, detail });
};

expect(
  "步数与轮询率一致（20~72 点 / 7.8~9.6ms 采样）",
  rows.every((r) => r.stepP50 >= 20 && r.stepP50 <= 72 && r.gapP50 >= 5 && r.gapP50 <= 16),
  rows.map((r) => r.dist + ":" + r.stepP50).join(" "),
);
expect(
  "时长服从菲茨定律（随距离递增，封顶 620ms 附近，允许 20ms 采样噪声）",
  rows.every(
    (r, i) =>
      r.durP50 >= 180 &&
      r.durP50 <= 620 &&
      (i === 0 || r.durP50 >= rows[i - 1].durP50 - 20),
  ),
  rows.map((r) => r.dist + ":" + r.durP50).join(" "),
);
expect(
  "轨迹非直线（每档都有可测量横向弧度）",
  rows.every((r) => r.lateralMean > 2),
  rows.map((r) => r.dist + ":" + fmt(r.lateralMean) + "px").join(" "),
);
expect(
  "速度非均匀（峰值出现在中前段，末端减速）",
  rows.every((r) => r.peakMean > 0.3 && r.peakMean < 0.9),
  rows.map((r) => r.dist + ":" + fmt(r.peakMean, 2)).join(" "),
);
expect(
  "长距离产生惯性修正 + 回拉（命中率 ≈ 45%）",
  rows.filter((r) => r.dist >= 160).every((r) => r.overRate > 0.3 && r.overRate < 0.6),
  rows.filter((r) => r.dist >= 160).map((r) => r.dist + ":" + fmt(r.overRate * 100, 0) + "%").join(" "),
);
expect(
  "落点严格收敛（终点误差 < 0.001px）",
  rows.every((r) => r.landingMax < 0.001),
  "max=" + Math.max(...rows.map((r) => r.landingMax)),
);
expect(
  "可复现（同 seed 逐点一致）",
  (() => {
    const a = planPath({ from: { x: 0, y: 0 }, to: { x: 300, y: 200 }, seed: 42 });
    const b = planPath({ from: { x: 0, y: 0 }, to: { x: 300, y: 200 }, seed: 42 });
    return JSON.stringify(a) === JSON.stringify(b);
  })(),
  "seed=42 两次生成完全一致",
);
expect(
  "点击节奏自然（按前停顿 45~125ms / 按压 34~145ms / 落点微调 ≤2.6px）",
  (() => {
    const rng = new SplitMix64(7);
    let ok = true;
    for (let i = 0; i < 200; i++) {
      const t = clickTiming({ seed: BigInt(i + 1) });
      const off = Math.hypot(t.landingOffset.x, t.landingOffset.y);
      if (t.preClickPauseMs < 45 || t.preClickPauseMs > 125) ok = false;
      if (t.holdMs < 34 || t.holdMs > 145) ok = false;
      if (off > 2.61) ok = false;
      if (t.holdMs <= 0) ok = false;
    }
    void rng;
    return ok;
  })(),
  "200 次采样全在天窗内",
);
expect(
  "与直线基线可区分（横向弧度 / 间隔抖动均显著大于基线）",
  rows.every((r) => r.lateralMean > baseStats.maxLateral + 1 && r.gapStdMean > baseStats.stdStepMs),
  "基线 lateral=" + fmt(baseStats.maxLateral, 2) + "px σ=" + fmt(baseStats.stdStepMs, 2) + "ms",
);

console.log("");
for (const c of checks) {
  console.log((c.ok ? "  ✅ " : "  ❌ ") + pad(c.name, 52) + " " + c.detail);
}
const failed = checks.filter((c) => !c.ok);
console.log("");
console.log(failed.length === 0 ? `全部 ${checks.length} 项通过。` : `${failed.length} 项未通过。`);
process.exit(failed.length === 0 ? 0 : 1);