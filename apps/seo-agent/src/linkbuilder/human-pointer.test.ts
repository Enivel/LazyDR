import assert from "node:assert/strict";
import test from "node:test";
import { planTrajectory, trajectoryMetrics, type Point2D } from "./human-pointer.js";

const SEEDS = [7, 42, 1337, 20261203] as const;

const DISTANCE_CASES: ReadonlyArray<{ label: string; from: Point2D; to: Point2D }> = [
  { label: "short-50px", from: { x: 120, y: 160 }, to: { x: 160, y: 190 } },
  { label: "medium-short-130px", from: { x: 300, y: 220 }, to: { x: 180, y: 270 } },
  { label: "medium-300px", from: { x: 80, y: 500 }, to: { x: 320, y: 320 } },
  { label: "medium-long-648px", from: { x: 100, y: 100 }, to: { x: 660, y: 425 } },
  { label: "long-1150px", from: { x: 60, y: 820 }, to: { x: 1080, y: 290 } },
];

test("planTrajectory & trajectoryMetrics satisfy invariants across 4 seeds × 5 distances (20 trajectories)", () => {
  const stepStdDevs: number[] = [];
  let totalChecked = 0;

  for (const distCase of DISTANCE_CASES) {
    const perDistanceStdDevs = new Set<number>();
    const expectedDistance = Math.hypot(
      distCase.to.x - distCase.from.x,
      distCase.to.y - distCase.from.y,
    );
    const expectedDurationMs = Math.round(150 + 120 * Math.log2(expectedDistance / 24 + 1));

    for (const seed of SEEDS) {
      const tag = `${distCase.label}/seed=${seed}`;
      const points = planTrajectory(distCase.from, distCase.to, { seed });
      const metrics = trajectoryMetrics(points, distCase.to);
      totalChecked++;

      // 1. Sample count > 8
      assert.ok(points.length > 8, `[${tag}] expected samples > 8, got ${points.length}`);
      assert.equal(metrics.samples, points.length, `[${tag}] metrics.samples mismatch`);

      // 2. Integer coordinates, strictly increasing timestamps, no consecutive duplicate coordinates
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        assert.ok(Number.isInteger(pt.x), `[${tag}] x at index ${i} is not integer: ${pt.x}`);
        assert.ok(Number.isInteger(pt.y), `[${tag}] y at index ${i} is not integer: ${pt.y}`);
        assert.ok(Number.isFinite(pt.t), `[${tag}] t at index ${i} is not finite: ${pt.t}`);

        if (i > 0) {
          const prev = points[i - 1];
          assert.ok(
            pt.t > prev.t,
            `[${tag}] timestamp not strictly increasing at ${i}: ${prev.t} -> ${pt.t}`,
          );
          assert.ok(
            pt.x !== prev.x || pt.y !== prev.y,
            `[${tag}] consecutive duplicate point at ${i}: (${pt.x}, ${pt.y})`,
          );
        }
      }

      // 3. Zero end error and exact final point match
      const last = points[points.length - 1];
      assert.equal(last.x, distCase.to.x, `[${tag}] final x mismatch`);
      assert.equal(last.y, distCase.to.y, `[${tag}] final y mismatch`);
      assert.equal(metrics.endErrorPx, 0, `[${tag}] endErrorPx must be 0, got ${metrics.endErrorPx}`);

      // 4. Path ratio in 1.0 ~ 1.15
      assert.ok(
        metrics.pathRatio >= 1.0 && metrics.pathRatio <= 1.15,
        `[${tag}] pathRatio out of [1.0, 1.15]: ${metrics.pathRatio}`,
      );

      // 5. Fitts duration and positive kinematic profile
      assert.ok(
        Math.abs(metrics.durationMs - expectedDurationMs) <= 2,
        `[${tag}] durationMs=${metrics.durationMs} deviates from Fitts ${expectedDurationMs}`,
      );
      assert.ok(metrics.peakSpeed > metrics.meanSpeed, `[${tag}] peakSpeed must exceed meanSpeed`);
      assert.ok(
        metrics.peakVelocityAt > 0.1 && metrics.peakVelocityAt < 0.85,
        `[${tag}] peakVelocityAt out of realistic range: ${metrics.peakVelocityAt}`,
      );
      assert.ok(metrics.maxStepPx > 0, `[${tag}] maxStepPx must be positive`);
      assert.ok(
        Number.isFinite(metrics.stepStdDev) && metrics.stepStdDev > 0,
        `[${tag}] stepStdDev must be positive finite, got ${metrics.stepStdDev}`,
      );

      stepStdDevs.push(metrics.stepStdDev);
      perDistanceStdDevs.add(metrics.stepStdDev);
    }

    assert.ok(
      perDistanceStdDevs.size > 1,
      `[${distCase.label}] stepStdDev across seeds should not be constant`,
    );
  }

  assert.equal(totalChecked, 20);
  const uniqueStdDevs = new Set(stepStdDevs.map((v) => v.toFixed(9)));
  assert.ok(
    uniqueStdDevs.size > 10,
    `Expected diverse stepStdDev across 20 trajectories, got only ${uniqueStdDevs.size} distinct values`,
  );
  assert.equal(
    new Set(stepStdDevs).size,
    20,
    "All 20 trajectories should produce distinct stepStdDev values",
  );
});

test("planTrajectory is deterministic per seed and never invokes Math.random", () => {
  const originalRandom = Math.random;
  Math.random = () => {
    throw new Error("Math.random must not be called");
  };

  try {
    const from = { x: 45, y: 90 };
    const to = { x: 520, y: 380 };
    const runA = planTrajectory(from, to, { seed: 987654321, targetWidthPx: 32 });
    const runB = planTrajectory(from, to, { seed: 987654321, targetWidthPx: 32 });
    const runC = planTrajectory(from, to, { seed: 987654322, targetWidthPx: 32 });

    assert.deepEqual(runA, runB, "Same seed and options must produce identical trajectory");
    assert.notDeepEqual(runA, runC, "Different seeds must produce different trajectories");
  } finally {
    Math.random = originalRandom;
  }
});

test("planTrajectory respects explicit boundary options and degenerate zero-distance case", () => {
  const from = { x: 50, y: 60 };
  const to = { x: 450, y: 360 }; // D = 500

  const highBound = planTrajectory(from, to, {
    seed: 11,
    targetWidthPx: 16,
    samplingHz: 125,
    overshoot: 0.05,
    tremorPx: 1.2,
  });
  const mHigh = trajectoryMetrics(highBound, to);
  assert.equal(mHigh.endErrorPx, 0);
  assert.ok(mHigh.pathRatio >= 1.0 && mHigh.pathRatio <= 1.15, `highBound pathRatio=${mHigh.pathRatio}`);
  assert.ok(mHigh.samples > 8);

  const lowBound = planTrajectory(from, to, {
    seed: 11,
    targetWidthPx: 48,
    samplingHz: 60,
    overshoot: 0.01,
    tremorPx: 0.3,
  });
  const mLow = trajectoryMetrics(lowBound, to);
  assert.equal(mLow.endErrorPx, 0);
  assert.ok(mLow.pathRatio >= 1.0 && mLow.pathRatio <= 1.15, `lowBound pathRatio=${mLow.pathRatio}`);
  assert.ok(mLow.durationMs < mHigh.durationMs, "Larger target width should reduce Fitts duration");

  const stationary = planTrajectory({ x: 200, y: 200 }, { x: 200, y: 200 }, { seed: 1 });
  assert.equal(stationary.length, 1);
  assert.deepEqual(stationary[0], { x: 200, y: 200, t: 0 });
  const mZero = trajectoryMetrics(stationary, { x: 200, y: 200 });
  assert.equal(mZero.endErrorPx, 0);
  assert.equal(mZero.distancePx, 0);
  assert.equal(mZero.pathRatio, 1);
});
