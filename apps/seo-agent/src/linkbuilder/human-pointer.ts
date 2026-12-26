export interface Point2D {
  x: number;
  y: number;
}

export interface TrajectoryPoint {
  x: number;
  y: number;
  t: number;
}

export interface PlanTrajectoryOptions {
  seed: number;
  targetWidthPx?: number;
  samplingHz?: number;
  overshoot?: number;
  tremorPx?: number;
}

export interface TrajectoryMetrics {
  distancePx: number;
  pathRatio: number;
  peakVelocityAt: number;
  peakSpeed: number;
  meanSpeed: number;
  maxStepPx: number;
  stepStdDev: number;
  endErrorPx: number;
  durationMs: number;
  samples: number;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Deterministic 32-bit PRNG (SplitMix32 seed mixer + Mulberry32 generator).
 * Pure function with zero external state; never touches Math.random.
 */
function createPrng(seed: number): () => number {
  const normalized = Number.isFinite(seed) ? seed : 0;
  const intPart = Math.trunc(normalized) | 0;
  const fracPart = Math.round((normalized - Math.trunc(normalized)) * 4294967296) | 0;

  let h = 0x9e3779b9;
  h = Math.imul(h ^ intPart, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ fracPart, 0xc2b2ae35);
  let state = (h ^ (h >>> 16)) >>> 0;
  if (state === 0) state = 0x6d2b79f5;

  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Minimum-jerk position profile: s(u) = 10u^3 - 15u^4 + 6u^5 for u in [0, 1].
 */
function minimumJerk(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const u3 = u * u * u;
  return u3 * (10 - 15 * u + 6 * u * u);
}

/**
 * Normalized minimum-jerk speed bell curve in [0, 1] (peaks at u = 0.5 with value 1).
 */
function minimumJerkSpeedBell(u: number): number {
  if (u <= 0 || u >= 1) return 0;
  const term = u * (1 - u);
  return 16 * term * term;
}

function mergeConsecutiveDuplicates(points: TrajectoryPoint[]): TrajectoryPoint[] {
  const merged: TrajectoryPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...pt });
      continue;
    }
    if (pt.x === prev.x && pt.y === prev.y) {
      // If the final point merges into the previous point, preserve final timestamp
      if (i === points.length - 1 && pt.t > prev.t) {
        prev.t = pt.t;
      }
      continue;
    }
    merged.push({
      x: pt.x,
      y: pt.y,
      t: pt.t > prev.t ? pt.t : prev.t + 1,
    });
  }
  return merged;
}

/**
 * Collapses 1px axis-aligned staircase artifacts ((0,0)->(1,0)->(1,1)) into a single
 * 8-connected diagonal step when enough samples remain, preventing Manhattan quantization
 * from artificially inflating path length on slow diagonal segments.
 */
function collapseUnitStaircases(points: TrajectoryPoint[], minSamples: number): TrajectoryPoint[] {
  if (points.length <= minSamples) return points;
  const out: TrajectoryPoint[] = [points[0]];
  let remainingBudget = points.length - minSamples;

  for (let i = 1; i < points.length - 1; i++) {
    const prev = out[out.length - 1];
    const curr = points[i];
    const next = points[i + 1];

    if (remainingBudget > 0) {
      const step1Manhattan = Math.abs(curr.x - prev.x) + Math.abs(curr.y - prev.y);
      const step2Manhattan = Math.abs(next.x - curr.x) + Math.abs(next.y - curr.y);
      const diagDx = Math.abs(next.x - prev.x);
      const diagDy = Math.abs(next.y - prev.y);

      if (step1Manhattan === 1 && step2Manhattan === 1 && diagDx === 1 && diagDy === 1) {
        remainingBudget--;
        continue;
      }
    }
    out.push(curr);
  }

  out.push(points[points.length - 1]);
  return out;
}

/**
 * Plans a human-like pointer trajectory from `from` to `to`:
 * - Duration via Fitts's law: T = 150 + 120 * log2(D / W + 1) ms
 * - Displacement via minimum-jerk polynomial s(u) = 10u^3 - 15u^4 + 6u^5
 * - Primary submovement overshoots by 1%~5%, followed by an 18%~30% duration corrective submovement
 * - Dual-band physiological sinusoidal tremor (9~13Hz and 18~28Hz, amplitude 0.3~1.2px) decaying to 0 before landing
 * - Sampled at 60~125Hz with strictly increasing timestamps, integer coordinates, deduplicated consecutive points, and exact endpoint match
 */
export function planTrajectory(
  from: Point2D,
  to: Point2D,
  opts: PlanTrajectoryOptions,
): TrajectoryPoint[] {
  const rng = createPrng(opts.seed);

  const startX = Math.round(from.x);
  const startY = Math.round(from.y);
  const endX = Math.round(to.x);
  const endY = Math.round(to.y);

  const dx = endX - startX;
  const dy = endY - startY;
  const distance = Math.hypot(dx, dy);

  const targetWidthPx =
    opts.targetWidthPx !== undefined && Number.isFinite(opts.targetWidthPx)
      ? Math.max(1, opts.targetWidthPx)
      : 24;

  const durationFloatMs = 150 + 120 * Math.log2(distance / targetWidthPx + 1);
  const totalMs = Math.max(1, Math.round(durationFloatMs));

  if (distance === 0) {
    return [{ x: endX, y: endY, t: 0 }];
  }

  // Unit tangent and normal vectors
  const ux = dx / distance;
  const uy = dy / distance;
  const nx = -uy;
  const ny = ux;

  // Sampling rate in [60, 125] Hz
  const samplingHz =
    opts.samplingHz !== undefined && Number.isFinite(opts.samplingHz)
      ? clamp(opts.samplingHz, 60, 125)
      : 75 + rng() * 50;

  // Primary overshoot ratio in [0.01, 0.05] (1% ~ 5%); ensure >= ~1.1px on shorter moves so overshoot survives integer rounding
  const defaultMinOvershoot = clamp(1.1 / distance, 0.01, 0.03);
  const overshootRatio =
    opts.overshoot !== undefined && Number.isFinite(opts.overshoot)
      ? clamp(opts.overshoot, 0.01, 0.05)
      : defaultMinOvershoot + rng() * (0.046 - defaultMinOvershoot);

  // Corrective submovement time share in [0.18, 0.30] (18% ~ 30%)
  const correctionShare = 0.18 + rng() * 0.12;
  const primaryMs = durationFloatMs * (1 - correctionShare);
  const correctionMs = durationFloatMs - primaryMs;

  // Slight lateral offset at overshoot apex and subtle arc during primary transport
  const apexLateralPx = (rng() * 2 - 1) * Math.min(2.5, distance * 0.008);
  const arcAmpPx = (rng() * 2 - 1) * Math.min(5.0, distance * 0.012);

  const primaryDist = distance * (1 + overshootRatio);
  const overX = startX + ux * primaryDist + nx * apexLateralPx;
  const overY = startY + uy * primaryDist + ny * apexLateralPx;

  // Physiological tremor: low band 9~13Hz, high band 18~28Hz, amplitude 0.3~1.2px
  const freqLowHz = 9 + rng() * 4;
  const freqHighHz = 18 + rng() * 10;
  const phaseLowN = rng() * Math.PI * 2;
  const phaseHighN = rng() * Math.PI * 2;
  const phaseLowT = rng() * Math.PI * 2;
  const phaseHighT = rng() * Math.PI * 2;

  const tremorAmpPx =
    opts.tremorPx !== undefined && Number.isFinite(opts.tremorPx)
      ? clamp(opts.tremorPx, 0.3, 1.2)
      : 0.3 + rng() * 0.9;

  const sampleIntervals = Math.max(9, Math.round((durationFloatMs / 1000) * samplingHz));
  const rawPoints: TrajectoryPoint[] = [];
  let prevT = -1;

  for (let i = 0; i <= sampleIntervals; i++) {
    const progress = i / sampleIntervals;
    let tMs: number;
    if (i === 0) {
      tMs = 0;
    } else if (i === sampleIntervals) {
      tMs = Math.max(prevT + 1, totalMs);
    } else {
      const jitterMs = (rng() - 0.5) * 1.2;
      const candidate = Math.round(progress * totalMs + jitterMs);
      tMs = Math.max(prevT + 1, candidate);
    }
    prevT = tMs;

    const elapsedMs = Math.min(durationFloatMs, (tMs / Math.max(totalMs, prevT)) * durationFloatMs);

    let baseX: number;
    let baseY: number;
    let tremorEnvelope: number;

    if (i === 0) {
      baseX = startX;
      baseY = startY;
      tremorEnvelope = 0;
    } else if (i === sampleIntervals) {
      baseX = endX;
      baseY = endY;
      tremorEnvelope = 0;
    } else if (elapsedMs <= primaryMs) {
      const u1 = elapsedMs / primaryMs;
      const s1 = minimumJerk(u1);
      const lateralArc = arcAmpPx * Math.sin(Math.PI * s1);
      baseX = startX + (overX - startX) * s1 + nx * lateralArc;
      baseY = startY + (overY - startY) * s1 + ny * lateralArc;
      // Modulate tremor by movement bell so peak amplitude equals tremorAmpPx and vanishes at endpoints
      tremorEnvelope = minimumJerkSpeedBell(u1);
    } else {
      const u2 = (elapsedMs - primaryMs) / correctionMs;
      const s2 = minimumJerk(u2);
      baseX = overX + (endX - overX) * s2;
      baseY = overY + (endY - overY) * s2;
      // Decay smoothly to 0 before landing
      tremorEnvelope = 0.3 * minimumJerkSpeedBell(u2) * (1 - u2);
    }

    const tSec = tMs / 1000;
    const waveN =
      0.65 * Math.sin(2 * Math.PI * freqLowHz * tSec + phaseLowN) +
      0.35 * Math.sin(2 * Math.PI * freqHighHz * tSec + phaseHighN);
    const waveT =
      0.65 * Math.sin(2 * Math.PI * freqLowHz * tSec + phaseLowT) +
      0.35 * Math.sin(2 * Math.PI * freqHighHz * tSec + phaseHighT);

    const offsetN = tremorAmpPx * tremorEnvelope * waveN;
    const offsetT = tremorAmpPx * 0.25 * tremorEnvelope * waveT;

    const px = Math.round(baseX + nx * offsetN + ux * offsetT);
    const py = Math.round(baseY + ny * offsetN + uy * offsetT);

    rawPoints.push({ x: px, y: py, t: tMs });
  }

  let cleaned = mergeConsecutiveDuplicates(rawPoints);
  cleaned = collapseUnitStaircases(cleaned, 12);

  // Enforce exact final target coordinate and re-deduplicate in case penultimate point matched target
  const last = cleaned[cleaned.length - 1];
  if (!last) {
    return [{ x: endX, y: endY, t: 0 }];
  }
  if (last.x !== endX || last.y !== endY) {
    last.x = endX;
    last.y = endY;
    cleaned = mergeConsecutiveDuplicates(cleaned);
  }

  return cleaned;
}

/**
 * Computes kinematic and geometric metrics for a sampled pointer trajectory.
 * Speeds (`peakSpeed`, `meanSpeed`) are reported in pixels per second (px/s),
 * and `peakVelocityAt` is the normalized timestamp ratio in [0, 1].
 */
export function trajectoryMetrics(
  points: ReadonlyArray<TrajectoryPoint>,
  target: Point2D,
): TrajectoryMetrics {
  const samples = points.length;
  if (samples === 0) {
    return {
      distancePx: 0,
      pathRatio: 1,
      peakVelocityAt: 0,
      peakSpeed: 0,
      meanSpeed: 0,
      maxStepPx: 0,
      stepStdDev: 0,
      endErrorPx: 0,
      durationMs: 0,
      samples: 0,
    };
  }

  const first = points[0];
  const last = points[samples - 1];
  const distancePx = Math.hypot(target.x - first.x, target.y - first.y);
  const endErrorPx = Math.hypot(target.x - last.x, target.y - last.y);
  const durationMs = Math.max(0, last.t - first.t);

  if (samples === 1) {
    return {
      distancePx,
      pathRatio: 1,
      peakVelocityAt: 0,
      peakSpeed: 0,
      meanSpeed: 0,
      maxStepPx: 0,
      stepStdDev: 0,
      endErrorPx,
      durationMs,
      samples: 1,
    };
  }

  const steps: number[] = [];
  let totalPathPx = 0;
  let peakSpeed = 0;
  let peakTimeMs = first.t;

  for (let i = 1; i < samples; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const stepPx = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const dtMs = curr.t - prev.t;

    steps.push(stepPx);
    totalPathPx += stepPx;

    if (dtMs > 0) {
      const speedPxPerSec = (stepPx / dtMs) * 1000;
      if (speedPxPerSec > peakSpeed) {
        peakSpeed = speedPxPerSec;
        peakTimeMs = (prev.t + curr.t) / 2;
      }
    }
  }

  const stepCount = steps.length;
  const meanStep = totalPathPx / stepCount;
  let varianceSum = 0;
  let maxStepPx = 0;
  for (const s of steps) {
    if (s > maxStepPx) maxStepPx = s;
    const diff = s - meanStep;
    varianceSum += diff * diff;
  }
  const stepStdDev = Math.sqrt(varianceSum / stepCount);

  const pathRatio = distancePx > 0 ? totalPathPx / distancePx : 1;
  const meanSpeed = durationMs > 0 ? (totalPathPx / durationMs) * 1000 : 0;
  const peakVelocityAt =
    durationMs > 0 ? clamp((peakTimeMs - first.t) / durationMs, 0, 1) : 0;

  return {
    distancePx,
    pathRatio,
    peakVelocityAt,
    peakSpeed,
    meanSpeed,
    maxStepPx,
    stepStdDev,
    endErrorPx,
    durationMs,
    samples,
  };
}
