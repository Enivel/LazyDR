import Foundation
import CoreGraphics

public struct MouseWaypoint: Sendable {
    public let point: CGPoint
    public let delayMs: Int

    public init(point: CGPoint, delayMs: Int) {
        self.point = point
        self.delayMs = delayMs
    }
}

public struct HumanClickTiming: Sendable {
    public let preClickPauseMs: Int
    public let holdMs: Int
    public let interClickGapMs: Int
    public let postClickRestorePauseMs: Int
    public let landingOffset: CGVector
    public let pressDrift: CGVector

    public init(
        preClickPauseMs: Int,
        holdMs: Int,
        interClickGapMs: Int,
        postClickRestorePauseMs: Int,
        landingOffset: CGVector,
        pressDrift: CGVector
    ) {
        self.preClickPauseMs = preClickPauseMs
        self.holdMs = holdMs
        self.interClickGapMs = interClickGapMs
        self.postClickRestorePauseMs = postClickRestorePauseMs
        self.landingOffset = landingOffset
        self.pressDrift = pressDrift
    }
}

/// 拟人鼠标轨迹生成器 v2：三次贝塞尔弧线 + 非对称菲茨/Minimum-Jerk 变速 + 低频惯性手部微晃 + 概率性过冲微调 + 拟人点击节奏。
public enum MouseTrajectory {

    private struct SplitMix64 {
        private var state: UInt64

        init(seed: UInt64) {
            self.state = seed == 0 ? 0x9E3779B97F4A7C15 : seed
        }

        mutating func nextUInt64() -> UInt64 {
            state &+= 0x9E3779B97F4A7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
            z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
            return z ^ (z >> 31)
        }

        /// 返回 [0, 1) 均匀分布浮点数
        mutating func nextUnit() -> Double {
            Double(nextUInt64() >> 11) * (1.0 / 9007199254740992.0)
        }

        mutating func range(_ low: Double, _ high: Double) -> Double {
            low + (high - low) * nextUnit()
        }

        /// 标准正态分布 N(0, 1)（Box-Muller 变换）
        mutating func nextGaussian() -> Double {
            let u1 = max(1e-12, nextUnit())
            let u2 = nextUnit()
            return sqrt(-2.0 * log(u1)) * cos(2.0 * Double.pi * u2)
        }

        /// 三角分布逆变换采样，用于拟人单峰节奏与时长分布
        mutating func triangular(_ low: Double, _ mode: Double, _ high: Double) -> Double {
            guard high > low else { return low }
            let clampedMode = min(high, max(low, mode))
            let u = nextUnit()
            let split = (clampedMode - low) / (high - low)
            if u < split {
                return low + sqrt(u * (high - low) * (clampedMode - low))
            } else {
                return high - sqrt((1.0 - u) * (high - low) * (high - clampedMode))
            }
        }
    }

    /// 生成单次点击所需的拟人节奏参数（落地微偏、按前停顿、按压时长、连击间隔、微漂移等）。
    public static func humanClickTiming(baseHoldMs: Int = 55, seed: UInt64? = nil) -> HumanClickTiming {
        var rng = SplitMix64(seed: seed ?? UInt64.random(in: 1...UInt64.max))

        let preClickPauseMs = Int(rng.triangular(45.0, 76.0, 125.0).rounded())

        let holdMs: Int
        if baseHoldMs <= 140 {
            let center = Double(max(48, baseHoldMs))
            let varied = center + rng.triangular(-16.0, 4.0, 28.0)
            holdMs = Int(min(145.0, max(34.0, varied)).rounded())
        } else {
            let factor = rng.triangular(0.90, 1.0, 1.12)
            let raw = Double(baseHoldMs) * factor
            let low = Double(max(120, baseHoldMs - 40))
            let high = Double(baseHoldMs + 60)
            holdMs = Int(min(high, max(low, raw)).rounded())
        }

        let interClickGapMs = Int(rng.triangular(55.0, 82.0, 118.0).rounded())
        let postClickRestorePauseMs = Int(rng.triangular(65.0, 92.0, 138.0).rounded())

        var lx = rng.nextGaussian() * 1.25
        var ly = rng.nextGaussian() * 1.25
        let lr = hypot(lx, ly)
        if lr > 2.6, lr > 0 {
            let scale = 2.6 / lr
            lx *= scale
            ly *= scale
        }
        let landingOffset = CGVector(dx: lx, dy: ly)

        let pressDrift: CGVector
        if rng.nextUnit() < 0.35 {
            let angle = rng.range(0.0, 2.0 * Double.pi)
            let mag = rng.range(0.2, 0.7)
            pressDrift = CGVector(dx: cos(angle) * mag, dy: sin(angle) * mag)
        } else {
            pressDrift = .zero
        }

        return HumanClickTiming(
            preClickPauseMs: preClickPauseMs,
            holdMs: holdMs,
            interClickGapMs: interClickGapMs,
            postClickRestorePauseMs: postClickRestorePauseMs,
            landingOffset: landingOffset,
            pressDrift: pressDrift
        )
    }

    /// 生成从 `start` 到 `end` 的光滑拟人轨迹点序列；最后一个点严格收敛至 `end` 且 `delayMs == 0`。
    public static func generate(
        from start: CGPoint,
        to end: CGPoint,
        durationMs overrideDurationMs: Int? = nil,
        overshootProbability: Double = 0.45,
        seed: UInt64? = nil
    ) -> [MouseWaypoint] {
        let dx = Double(end.x - start.x)
        let dy = Double(end.y - start.y)
        let dist = hypot(dx, dy)
        guard dist >= 2.0 else {
            return [MouseWaypoint(point: end, delayMs: 0)]
        }

        var rng = SplitMix64(seed: seed ?? UInt64.random(in: 1...UInt64.max))

        // 菲茨定律：距离越远耗时越长，叠加单峰自然速度浮动
        let rawDuration: Int
        if let overrideDurationMs {
            rawDuration = overrideDurationMs
        } else {
            let base = 175.0 + 95.0 * log2(1.0 + dist / 40.0)
            let varied = base * rng.triangular(0.88, 1.0, 1.14)
            rawDuration = Int(min(560.0, max(195.0, varied)).rounded())
        }
        let totalMs = max(80, rawDuration)

        // 长距离移动概率性产生自然小幅过冲与回拉修正
        let clampedOvershootProb = max(0.0, min(1.0, overshootProbability))
        if dist >= 160.0 && clampedOvershootProb > 0.0 && rng.nextUnit() < clampedOvershootProb {
            let ux = dx / dist
            let uy = dy / dist
            let overDist = min(13.0, max(4.2, dist * rng.range(0.012, 0.028)))
            let angle = rng.triangular(-0.30, 0.0, 0.30)
            let ca = cos(angle)
            let sa = sin(angle)
            let ox = ux * ca - uy * sa
            let oy = ux * sa + uy * ca
            let overshootPoint = CGPoint(
                x: Double(end.x) + ox * overDist,
                y: Double(end.y) + oy * overDist
            )

            let settleMs = Int(rng.triangular(18.0, 30.0, 52.0).rounded())
            let correctMs = min(125, max(65, Int((Double(totalMs) * rng.range(0.18, 0.24)).rounded())))
            let mainMs = max(120, totalMs - settleMs - correctMs)

            var result = buildSegment(
                from: start,
                to: overshootPoint,
                durationMs: mainMs,
                minSteps: 20,
                arcScale: 1.0,
                swayScale: 1.0,
                finalDelayMs: settleMs,
                rng: &rng
            )
            let corrective = buildSegment(
                from: overshootPoint,
                to: end,
                durationMs: correctMs,
                minSteps: 7,
                arcScale: 0.7,
                swayScale: 0.25,
                finalDelayMs: 0,
                rng: &rng
            )
            result.append(contentsOf: corrective)
            return result
        }

        return buildSegment(
            from: start,
            to: end,
            durationMs: totalMs,
            minSteps: 20,
            arcScale: 1.0,
            swayScale: 1.0,
            finalDelayMs: 0,
            rng: &rng
        )
    }

    private static func buildSegment(
        from start: CGPoint,
        to end: CGPoint,
        durationMs: Int,
        minSteps: Int,
        arcScale: Double,
        swayScale: Double,
        finalDelayMs: Int,
        rng: inout SplitMix64
    ) -> [MouseWaypoint] {
        let dx = Double(end.x - start.x)
        let dy = Double(end.y - start.y)
        let dist = hypot(dx, dy)
        guard dist >= 0.5 else {
            return [MouseWaypoint(point: end, delayMs: finalDelayMs)]
        }

        let pollingMs = rng.range(7.8, 9.6)
        let steps = max(minSteps, min(72, Int((Double(durationMs) / pollingMs).rounded())))

        let ux = dx / dist
        let uy = dy / dist
        let nx = -uy
        let ny = ux
        let sign = rng.nextUnit() >= 0.5 ? 1.0 : -1.0
        let arc = min(dist * rng.range(0.07, 0.17), 105.0) * arcScale * sign

        let t1 = rng.range(0.22, 0.38)
        let o1 = arc * rng.range(0.75, 1.15)
        let p1 = CGPoint(
            x: Double(start.x) + ux * (dist * t1) + nx * o1,
            y: Double(start.y) + uy * (dist * t1) + ny * o1
        )

        let t2 = rng.range(0.62, 0.80)
        let o2: Double
        if rng.nextUnit() < 0.15 {
            // 15% 概率出现柔和的手腕二次换向 S 弯
            o2 = -arc * rng.range(0.08, 0.26)
        } else {
            o2 = arc * rng.range(0.35, 0.90)
        }
        let p2 = CGPoint(
            x: Double(start.x) + ux * (dist * t2) + nx * o2,
            y: Double(start.y) + uy * (dist * t2) + ny * o2
        )

        // 非对称拟人速度曲线：起步更利落，末端精细瞄准减速更绵长
        let skew = rng.range(0.78, 0.88)
        let baseStepMs = Double(durationMs) / Double(steps)

        var waypoints: [MouseWaypoint] = []
        waypoints.reserveCapacity(steps)

        // 二阶低通惯性滤波手部微晃（低频平滑曲线，避免高频锯齿抖动）
        var swayX = 0.0
        var swayY = 0.0
        var swayVX = 0.0
        var swayVY = 0.0
        let maxSway = 3.0 * swayScale
        var paceNoise = 0.0

        for i in 1...steps {
            if i == steps {
                waypoints.append(MouseWaypoint(point: end, delayMs: finalDelayMs))
                break
            }

            let u = Double(i) / Double(steps)
            let uw = pow(u, skew)
            let s = uw * uw * uw * (10.0 + uw * (-15.0 + 6.0 * uw))
            let oms = 1.0 - s

            let bx = oms * oms * oms * Double(start.x)
                + 3.0 * oms * oms * s * Double(p1.x)
                + 3.0 * oms * s * s * Double(p2.x)
                + s * s * s * Double(end.x)
            let by = oms * oms * oms * Double(start.y)
                + 3.0 * oms * oms * s * Double(p1.y)
                + 3.0 * oms * s * s * Double(p2.y)
                + s * s * s * Double(end.y)

            swayVX = 0.78 * swayVX + rng.nextGaussian() * 0.16 * swayScale
            swayVY = 0.78 * swayVY + rng.nextGaussian() * 0.16 * swayScale
            swayX = 0.90 * swayX + swayVX
            swayY = 0.90 * swayY + swayVY
            let swayMag = hypot(swayX, swayY)
            if swayMag > maxSway, swayMag > 0 {
                let clampScale = maxSway / swayMag
                swayX *= clampScale
                swayY *= clampScale
            }

            let env = sin(Double.pi * u)
            let envSq = env * env
            let pt = CGPoint(x: bx + swayX * envSq, y: by + swayY * envSq)

            paceNoise = max(-0.18, min(0.20, 0.65 * paceNoise + rng.nextGaussian() * 0.08))
            let stepDelay = max(5, Int((baseStepMs * (1.0 + paceNoise)).rounded()))
            waypoints.append(MouseWaypoint(point: pt, delayMs: stepDelay))
        }

        return waypoints
    }
}
