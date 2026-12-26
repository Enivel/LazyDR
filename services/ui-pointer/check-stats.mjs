#!/usr/bin/env node
/**
 * audit.mjs — 用公开文献里常见的"路径 vs 直线"鼠标动力学判别特征，审自己的轨迹。
 *
 * 参考基线（经验区间，来自鼠标动力学/行为生物识别常见的判别维度）：
 *   - 采样间隔非整数量化：真机事件时间戳带小数（8.03 / 8.37ms），脚本常是整数毫秒
 *   - 时长变异系数 CV：参考 0.12~0.35；固定公式生成器通常 <0.10
 *   - 速度剖面亚运动（submovement）峰数：>300px 的移动通常 2~4 个峰（主运动 + 修正）
 *   - 间隔序列 lag-1 自相关：浏览器按帧合并，人的 |r| 通常 <0.45；AR(1) 建模会偏高
 *   - 细微抖动量带（8~12Hz）能量占比：手部持续存在，纯平滑曲线几乎为 0
 *   - 惯性修正率与 Fitts 难度 IE 的相关性：目标越小/越远，人越容易惯性修正
 *   - 峰值速度位置（progress）的离散度：人因试次波动，std 通常 >0.06
 *
 * 运行：node services/ui-pointer/check-stats.mjs
 */

import { planPath, pathStats } from "./pointer-path.mjs";

const N = 240;
const fmt = (v, d = 2) => Number(v).toFixed(d);
const pad = (s, n) => String(s).padEnd(n, " ");
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const std = (a) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((v) => (v - m) ** 2)));
};
const cv = (a) => std(a) / Math.max(1e-9, mean(a));

function lag1(xs) {
  const m = mean(xs);
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) {
    den += (xs[i] - m) ** 2;
    if (i) num += (xs[i] - m) * (xs[i - 1] - m);
  }
  return den > 0 ? num / den : 0;
}

/** Goertzel：单频能量 */
function goertzel(xs, freq, fs) {
  const w = (2 * Math.PI * freq) / fs;
  const c = 2 * Math.cos(w);
  let s0 = 0, s1 = 0, s2 = 0;
  for (const x of xs) {
    s0 = x + c * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

/** 速度序列平滑后的宏观亚运动峰（窗口 5，>25% 峰值，峰间隔 ≥3 点） */
function submovePeaks(path) {
  const raw = path.map((p) => p.v || 0);
  const W = 5;
  const v = raw.map((_, i) => {
    const a = Math.max(0, i - Math.floor(W / 2));
    const b = Math.min(raw.length, a + W);
    return mean(raw.slice(a, b));
  });
  const peak = Math.max(...v);
  if (peak <= 0) return 0;
  const idx = [];
  for (let i = 1; i < v.length - 1; i++) {
    if (v[i] > v[i - 1] && v[i] >= v[i + 1] && v[i] > peak * 0.25) idx.push(i);
  }
  const kept = [];
  for (const i of idx) if (!kept.length || i - kept[kept.length - 1] >= 3) kept.push(i);
  return kept.length;
}

function build(dist, angle) {
  const from = { x: 0, y: 0 };
  const to = { x: Math.cos(angle) * dist, y: Math.sin(angle) * dist };
  return planPath({ from, to, correctionChance: undefined });
}

const results = [];

// 1. 时间戳量化
{
  const fracs = [];
  for (let i = 0; i < 200; i++) {
    const p = build(400, (i * 37 * Math.PI) / 180);
    for (const q of p) if (q.delayMs > 0) fracs.push(q.delayMs % 1);
  }
  const nonZero = fracs.filter((f) => f > 1e-6).length / fracs.length;
  results.push({
    key: "时间戳小数位",
    value: fmt(nonZero * 100, 1) + "% 带小数",
    ref: "浏览器原生 100% 带小数（非整数毫秒）",
    ok: nonZero > 0.9,
    hint: "整数毫秒是明显的程序特征",
  });
}

// 2. 时长变异系数
{
  const cvs = [];
  for (const d of [240, 480, 960]) {
    const ds = [];
    for (let i = 0; i < N; i++) ds.push(pathStats(build(d, (i * 137.5 * Math.PI) / 180)).durationMs);
    cvs.push(cv(ds));
  }
  const m = mean(cvs);
  results.push({
    key: "时长变异系数 CV",
    value: fmt(m, 3),
    ref: "0.12 ~ 0.35",
    ok: m >= 0.1 && m <= 0.4,
    hint: "CV 过低 = 每个试次都像一个模子刻出来的",
  });
}

// 3. 亚运动峰数（长距离）
{
  const counts = [];
  for (let i = 0; i < 120; i++) {
    counts.push(submovePeaks(build(480, (i * 137.5 * Math.PI) / 180)));
  }
  const m = mean(counts);
  results.push({
    key: "长距离速度峰数",
    value: fmt(m, 2) + " 峰",
    ref: "480px 通常 2~4 峰（主运动 + 1~3 次修正）",
    ok: m >= 1.6,
    hint: "单峰钟形曲线是最经典的机器特征",
  });
}

// 4. 间隔 lag-1 自相关
{
  const rs = [];
  for (let i = 0; i < 80; i++) {
    const gaps = build(500, (i * 53 * Math.PI) / 180).map((p) => p.delayMs).filter((d) => d > 0);
    if (gaps.length > 10) rs.push(lag1(gaps));
  }
  const r = mean(rs);
  results.push({
    key: "间隔 lag-1 自相关",
    value: fmt(r, 3),
    ref: "|r| < 0.45（帧合并导致弱相关）",
    ok: Math.abs(r) < 0.45,
    hint: "AR(1) 强相关说明节拍是算法推出来的",
  });
}

// 5. 微颤是否真的注入了：同 seed 生成「带微颤 / 不带微颤」两份，比对横向差异
{
  const diffs = [];
  const ratios = [];
  for (let i = 0; i < 60; i++) {
    const from = { x: 0, y: 0 }, to = { x: 600, y: 0 };
    const withT = planPath({ from, to, seed: i + 1 });
    const noT = planPath({ from, to, seed: i + 1, tremor: false });
    const lateral = (p) => {
      const a = p[0], b = p[p.length - 1];
      const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
      return p.map((q) => ((q.x - a.x) * dy - (q.y - a.y) * dx) / L);
    };
    const la = lateral(withT), lb = lateral(noT);
    const rms = (arr) => Math.sqrt(arr.reduce((acc, v) => acc + v * v, 0) / Math.max(1, arr.length));
    const d = la.map((v, k) => v - lb[k]);
    diffs.push(rms(d));
    ratios.push(rms(d) / (rms(la) + 1e-9));
  }
  const dMean = mean(diffs);
  const rMean = mean(ratios);
  results.push({
    key: "微颤贡献（同 seed 对比）",
    value: `${fmt(dMean, 2)}px / 占比 ${fmt(rMean * 100, 1)}%`,
    ref: ">0.25px 且占比 >1%（注入必须可测）",
    ok: dMean > 0.25 && rMean > 0.01,
    hint: "微颤被低频摆动淹没，说明注入没生效",
  });
}

// 6. 惯性修正率 vs 距离（Fitts 难度）
{
  const rates = [];
  for (const d of [200, 400, 800, 1200]) {
    let hit = 0;
    for (let i = 0; i < 200; i++) {
      const p = build(d, (i * 137.5 * Math.PI) / 180);
      if (Math.max(...p.map((q) => q.progressRaw)) > 1.002) hit++;
    }
    rates.push(hit / 200);
  }
  const increasing = rates[3] - rates[0] >= 0.15;
  results.push({
    key: "惯性修正率随距离变化",
    value: rates.map((r) => fmt(r * 100, 0) + "%").join(" / "),
    ref: "难度越高（越远/目标越小）惯性修正越频繁",
    ok: increasing,
    hint: "常数概率说明是抛硬币，不是运动控制",
  });
}

// 7. 峰值速度位置的离散度
{
  const ps = [];
  for (let i = 0; i < N; i++) ps.push(pathStats(build(400, (i * 137.5 * Math.PI) / 180)).peakAtProgress);
  const s = std(ps);
  results.push({
    key: "峰值速度位置 std",
    value: fmt(s, 3),
    ref: ">0.06",
    ok: s > 0.06,
    hint: "固定在中点附近 = 套公式",
  });
}

// 曲率指标 SI = 实际路径长度 / 直线距离（人类参考 1.01~1.09）
{
  const out = [];
  for (const d of [120, 300, 600, 1000]) {
    const vals = [];
    for (let i = 0; i < 80; i++) {
      const from = { x: 0, y: 0 };
      const to = { x: d, y: 0 };
      const p = planPath({ from, to, seed: i + 1 });
      const s = pathStats(p, { from, to });
      vals.push(s.totalDistance / d);
    }
    vals.sort((a, b) => a - b);
    out.push(`${d}px ${vals[40].toFixed(3)}`);
  }
  console.log("");
  console.log("曲率指标 SI（路径长度/直线距离，人类 1.01~1.09 中位）：" + out.join(" · "));
}

// 中途停顿分布：真人移动时会停手，事件流里会出现几十到几百毫秒的空洞
{
  const rates = [];
  const means = [];
  for (const d of [240, 480, 960]) {
    let withPause = 0;
    let sum = 0;
    for (let i = 0; i < 200; i++) {
      const path = build(d, (i * 137.5 * Math.PI) / 180);
      const paused = path.reduce((acc, q) => acc + (q.pauseMs || 0), 0);
      if (paused > 0) { withPause++; sum += paused; }
    }
    rates.push(withPause / 200);
    means.push(withPause ? sum / withPause : 0);
  }
  console.log("");
  console.log("中途停顿：含停顿的移动比例 " + rates.map((r) => (r * 100).toFixed(0) + "%").join(" / ") +
    "，停顿均值 " + means.map((m) => m.toFixed(0) + "ms").join(" / "));
}

console.log("=".repeat(96));console.log("=".repeat(96));
console.log("路径分布统计 — 与常见指针路径统计区间对照");
console.log("=".repeat(96));
for (const r of results) {
  console.log((r.ok ? "  ✅ " : "  ❌ ") + pad(r.key, 22) + pad(r.value, 18) + "| 参考: " + r.ref);
  if (!r.ok) console.log("       ↳ " + r.hint);
}
const bad = results.filter((r) => !r.ok).length;
console.log("");
console.log(bad === 0 ? "全部落在参考区间内。" : `${bad}/${results.length} 项偏离参考区间。`);
process.exit(bad === 0 ? 0 : 1);