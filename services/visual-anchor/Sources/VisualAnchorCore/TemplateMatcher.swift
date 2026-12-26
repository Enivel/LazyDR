import Foundation
import CoreGraphics

/// 灰度模板图（用于两阶段二次识图，支持 Alpha 掩码过滤透明/圆角外缘，以 ZNCC 匹配）。
public struct TemplateImage: Sendable {
    public let luma: [Float]
    /// 可选前景掩码（1 参与匹配，0 忽略；全不透明模板为 nil）
    public let alphaMask: [UInt8]?
    /// 可选对立色度通道（R-Y 与 B-Y，用于彩色图标的色相校验，防止高对比灰度文字/控件误匹配）
    public let cr: [Float]?
    public let cb: [Float]?
    public let width: Int
    public let height: Int
    public let scale: Double

    public init(
        luma: [Float],
        alphaMask: [UInt8]? = nil,
        cr: [Float]? = nil,
        cb: [Float]? = nil,
        width: Int,
        height: Int,
        scale: Double = 1.0
    ) {
        precondition(width > 0 && height > 0, "template dimensions must be positive")
        precondition(scale.isFinite && scale > 0, "template scale must be finite and positive")
        precondition(luma.count == width * height, "template buffer size mismatch")
        if let mask = alphaMask {
            precondition(mask.count == width * height, "template alpha mask size mismatch")
        }
        if let cr {
            precondition(cr.count == width * height, "template cr buffer size mismatch")
        }
        if let cb {
            precondition(cb.count == width * height, "template cb buffer size mismatch")
        }
        self.luma = luma
        self.alphaMask = alphaMask
        self.cr = cr
        self.cb = cb
        self.width = width
        self.height = height
        self.scale = scale
    }

    /// 复用 ScreenFrameLoader 统一归一化到 sRGB，避免和主帧产生色彩空间偏差；
    /// 若存在透明像素（a < 200），自动生成 alphaMask 并对半透明边做反预乘还原。
    public static func loadPNG(at path: String, scale: Double = 1.0) throws -> TemplateImage {
        let frame = try ScreenFrameLoader.loadPNG(at: path, scale: scale)
        let count = frame.width * frame.height
        var luma = [Float](repeating: 0, count: count)
        var cr = [Float](repeating: 0, count: count)
        var cb = [Float](repeating: 0, count: count)
        var mask = [UInt8](repeating: 1, count: count)
        var hasTransparency = false

        frame.pixels.withUnsafeBufferPointer { p in
            for i in 0..<count {
                let base = i * 4
                let a = Int(p[base + 3])
                var r = Int(p[base])
                var g = Int(p[base + 1])
                var b = Int(p[base + 2])
                if a < 200 {
                    hasTransparency = true
                    mask[i] = 0
                } else if a < 255 {
                    // 反预乘还原真实 RGB（loadPNG 使用 premultipliedLast）
                    r = min(255, (r * 255) / a)
                    g = min(255, (g * 255) / a)
                    b = min(255, (b * 255) / a)
                }
                let y = 0.299 * Float(r) + 0.587 * Float(g) + 0.114 * Float(b)
                luma[i] = y
                cr[i] = Float(r) - y
                cb[i] = Float(b) - y
            }
        }
        return TemplateImage(
            luma: luma,
            alphaMask: hasTransparency ? mask : nil,
            cr: cr,
            cb: cb,
            width: frame.width,
            height: frame.height,
            scale: scale
        )
    }
}

public struct TemplateMatchResult {
    /// 全帧像素坐标系下的命中框
    public let rect: CGRect
    /// 归一化互相关得分 [-1, 1]（allowInvert=true 时为 [0, 1]）
    public let score: Double
    /// 命中的模板相对缩放倍率
    public let matchedScale: Double
}

/// 零依赖确定性多尺度匹配引擎（宽尺度边缘梯度方向匹配 + 柔和色相校验 + 积分图抗混叠 + 亚像素精修）。
public enum TemplateMatcher {

    public static let defaultROIScales: [Double] = [0.72, 0.80, 0.89, 1.00, 1.11, 1.24, 1.38]
    public static let defaultFullScreenScales: [Double] = [0.72, 0.85, 1.00, 1.18, 1.38]

    private struct GradPoint {
        let tx: Int
        let ty: Int
        let gx: Double
        let gy: Double
    }

    private struct TemplateGradientFeatures {
        let sparsePoints: [GradPoint]
        let validInteriorCoords: [(tx: Int, ty: Int)]?
        let validCount: Int
        let sparseGradNorm: Double
    }

    public static func match(
        template: TemplateImage,
        in frame: ScreenFrame,
        roi: CGRect,
        baseScale: Double,
        scaleFactors: [Double] = TemplateMatcher.defaultROIScales,
        allowInvert: Bool = false
    ) -> TemplateMatchResult? {
        matchCore(
            template: template,
            in: frame,
            roi: roi,
            baseScale: baseScale,
            scaleFactors: scaleFactors,
            allowInvert: allowInvert,
            polishScale: true
        )
    }

    private static func matchCore(
        template: TemplateImage,
        in frame: ScreenFrame,
        roi: CGRect,
        baseScale: Double,
        scaleFactors: [Double],
        allowInvert: Bool,
        polishScale: Bool
    ) -> TemplateMatchResult? {
        guard frame.width > 0, frame.height > 0,
              baseScale.isFinite, baseScale > 0 else { return nil }

        // 对超大模板（例如用户直接截了一块 120x80 的区域）自适应缩放到 <= 40px 再匹配，
        // 避免 O(W*H*tw*th) 在高分屏上卡死，同时按比例换算 step 保证映射回原帧尺寸精确不变。
        let (workTpl, tplRatio): (TemplateImage, Double) = {
            let longest = max(template.width, template.height)
            if longest > 44, let down = downsampleTemplate(template, maxSide: 40) {
                return (down.template, down.ratio)
            }
            return (template, 1.0)
        }()
        let workBaseScale = baseScale * tplRatio

        let tw = workTpl.width
        let th = workTpl.height
        let totalCount = tw * th
        guard totalCount > 0 else { return nil }

        // 提取有效前景像素索引并预处理零均值模板向量（亮度 + 可选色度）
        var activeCoords: [(tx: Int, ty: Int)] = []
        activeCoords.reserveCapacity(totalCount)
        var rawValues: [Double] = []
        rawValues.reserveCapacity(totalCount)
        let hasTemplateChroma = (workTpl.cr != nil && workTpl.cb != nil)
        var rawCr: [Double] = []
        var rawCb: [Double] = []
        if hasTemplateChroma {
            rawCr.reserveCapacity(totalCount)
            rawCb.reserveCapacity(totalCount)
        }

        for ty in 0..<th {
            let row = ty * tw
            for tx in 0..<tw {
                let idx = row + tx
                if let mask = workTpl.alphaMask, mask[idx] == 0 { continue }
                activeCoords.append((tx, ty))
                rawValues.append(Double(workTpl.luma[idx]))
                if let tCr = workTpl.cr, let tCb = workTpl.cb {
                    rawCr.append(Double(tCr[idx]))
                    rawCb.append(Double(tCb[idx]))
                }
            }
        }

        let activeCount = activeCoords.count
        guard activeCount >= 16 else { return nil }

        var tMean = 0.0
        for v in rawValues { tMean += v }
        tMean /= Double(activeCount)

        var crMean = 0.0
        var cbMean = 0.0
        if hasTemplateChroma {
            for v in rawCr { crMean += v }
            for v in rawCb { cbMean += v }
            crMean /= Double(activeCount)
            cbMean /= Double(activeCount)
        }

        var activePoints: [(tx: Int, ty: Int, tZero: Double, crZero: Double, cbZero: Double)] = []
        activePoints.reserveCapacity(activeCount)
        var tSq = 0.0
        var cSq = 0.0
        for i in 0..<activeCount {
            let d = rawValues[i] - tMean
            let dCr = hasTemplateChroma ? (rawCr[i] - crMean) : 0.0
            let dCb = hasTemplateChroma ? (rawCb[i] - cbMean) : 0.0
            activePoints.append((activeCoords[i].tx, activeCoords[i].ty, d, dCr, dCb))
            tSq += d * d
            cSq += dCr * dCr + dCb * dCb
        }
        let tNorm = tSq.squareRoot()

        let cNorm = cSq.squareRoot()
        let cRMS = cNorm / Double(activeCount).squareRoot()
        let isChromatic = hasTemplateChroma && cRMS >= 12.0

        let gradFeatures = buildTemplateGradientFeatures(workTpl, maxSparsePoints: 180)
        let useGradient = (tw >= 5 && th >= 5 && gradFeatures.sparsePoints.count >= 12 && gradFeatures.sparseGradNorm >= 16.0)
        guard useGradient || tNorm > 1e-4 else { return nil }

        // 将 ROI 裁剪到帧范围内并构建整数像素块，供积分图与双线性重采样共用
        let frameBounds = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
        let clipped = roi.intersection(frameBounds)
        guard !clipped.isNull, !clipped.isEmpty else { return nil }

        let ix0 = max(0, Int(clipped.minX.rounded(.down)))
        let iy0 = max(0, Int(clipped.minY.rounded(.down)))
        let ix1 = min(frame.width, Int(clipped.maxX.rounded(.up)))
        let iy1 = min(frame.height, Int(clipped.maxY.rounded(.up)))
        let rw = ix1 - ix0
        let rh = iy1 - iy0
        guard rw >= 2, rh >= 2 else { return nil }

        let (roiLuma, sat) = buildROILumaAndSAT(frame: frame, ix0: ix0, iy0: iy0, rw: rw, rh: rh)
        let chromaBuffers: (roiCr: [Double], satCr: [Double], roiCb: [Double], satCb: [Double])? = isChromatic
            ? buildROIChromaAndSAT(frame: frame, ix0: ix0, iy0: iy0, rw: rw, rh: rh)
            : nil

        let rx0 = clipped.minX
        let ry0 = clipped.minY
        let roiW = clipped.width
        let roiH = clipped.height
        let relRx0 = rx0 - Double(ix0)
        let relRy0 = ry0 - Double(iy0)

        let factors = scaleFactors.isEmpty ? [1.0] : scaleFactors
        let fMinVariance = 16.0 * Double(activeCount)
        let cMinVariance = 20.0 * Double(activeCount)
        let gMinVariance = 16.0 * Double(max(1, gradFeatures.validCount))
        let nmsDist = max(4, min(tw, th) / 3)

        var bestScore = -1.0
        var bestResult: TemplateMatchResult? = nil

        for factor in factors {
            guard factor.isFinite, factor > 0 else { continue }
            let s = workBaseScale * factor
            guard s > 0 else { continue }

            let gridW = Int((roiW / s).rounded(.down))
            let gridH = Int((roiH / s).rounded(.down))
            guard gridW >= tw, gridH >= th else { continue }

            let grid = sampleGrid(
                roiLuma: roiLuma, sat: sat, rw: rw, rh: rh,
                relRx0: relRx0, relRy0: relRy0, step: s, width: gridW, height: gridH
            )
            let gradField: (gx: [Float], gy: [Float], satGradSq: [Double])? = useGradient
                ? computeSmoothedSobel(grid: grid, width: gridW, height: gridH)
                : nil
            let gridCr: [Float]
            let gridCb: [Float]
            if let cb = chromaBuffers {
                gridCr = sampleGrid(
                    roiLuma: cb.roiCr, sat: cb.satCr, rw: rw, rh: rh,
                    relRx0: relRx0, relRy0: relRy0, step: s, width: gridW, height: gridH
                )
                gridCb = sampleGrid(
                    roiLuma: cb.roiCb, sat: cb.satCb, rw: rw, rh: rh,
                    relRx0: relRx0, relRy0: relRy0, step: s, width: gridW, height: gridH
                )
            } else {
                gridCr = []
                gridCb = []
            }
            let maxOx = gridW - tw
            let maxOy = gridH - th

            @inline(__always)
            func scoreAt(ox: Int, oy: Int) -> Double {
                var rawGrad = 0.0
                var gradScore = -1.0
                if let gf = gradField {
                    var dot = 0.0
                    gf.gx.withUnsafeBufferPointer { gxPtr in
                        gf.gy.withUnsafeBufferPointer { gyPtr in
                            let base = oy * gridW + ox
                            for pt in gradFeatures.sparsePoints {
                                let idx = base + pt.ty * gridW + pt.tx
                                dot += pt.gx * Double(gxPtr[idx]) + pt.gy * Double(gyPtr[idx])
                            }
                        }
                    }

                    let pGradSq: Double
                    if let coords = gradFeatures.validInteriorCoords {
                        var sumSq = 0.0
                        gf.gx.withUnsafeBufferPointer { gxPtr in
                            gf.gy.withUnsafeBufferPointer { gyPtr in
                                let base = oy * gridW + ox
                                for c in coords {
                                    let idx = base + c.ty * gridW + c.tx
                                    let vx = Double(gxPtr[idx])
                                    let vy = Double(gyPtr[idx])
                                    sumSq += vx * vx + vy * vy
                                }
                            }
                        }
                        pGradSq = sumSq
                    } else {
                        let satW = gridW + 1
                        let gx0 = ox + 1
                        let gy0 = oy + 1
                        let gx1 = ox + tw - 1
                        let gy1 = oy + th - 1
                        pGradSq = gf.satGradSq[gy1 * satW + gx1]
                            - gf.satGradSq[gy0 * satW + gx1]
                            - gf.satGradSq[gy1 * satW + gx0]
                            + gf.satGradSq[gy0 * satW + gx0]
                    }

                    if pGradSq >= gMinVariance {
                        let rg = dot / (gradFeatures.sparseGradNorm * pGradSq.squareRoot())
                        if rg.isFinite {
                            rawGrad = rg
                            gradScore = allowInvert ? abs(rg) : rg
                        }
                    } else {
                        return -1.0
                    }
                }

                var rawLuma = 0.0
                var lumaScore = -1.0
                if tNorm > 1e-4 {
                    var sumP = 0.0
                    var sumP2 = 0.0
                    var sumTP = 0.0
                    grid.withUnsafeBufferPointer { gPtr in
                        let base = oy * gridW + ox
                        for pt in activePoints {
                            let p = Double(gPtr[base + pt.ty * gridW + pt.tx])
                            sumP += p
                            sumP2 += p * p
                            sumTP += p * pt.tZero
                        }
                    }
                    let varSum = sumP2 - (sumP * sumP) / Double(activeCount)
                    if varSum >= fMinVariance {
                        let raw = sumTP / (tNorm * varSum.squareRoot())
                        if raw.isFinite {
                            rawLuma = raw
                            lumaScore = allowInvert ? abs(raw) : raw
                        }
                    } else if !useGradient {
                        return -1.0
                    }
                }

                let structScore: Double
                if !useGradient {
                    structScore = lumaScore
                } else if gradScore >= 0.55 && lumaScore > gradScore {
                    structScore = 0.35 * gradScore + 0.65 * lumaScore
                } else if gradScore >= 0.42 {
                    structScore = max(gradScore, 0.55 * gradScore + 0.45 * max(0.0, lumaScore))
                } else {
                    structScore = gradScore
                }

                if !isChromatic {
                    return structScore
                }
                guard structScore >= 0.30 || abs(rawGrad) >= 0.45 else {
                    return structScore
                }

                var sumCrP = 0.0, sumCrP2 = 0.0, sumCrTP = 0.0
                var sumCbP = 0.0, sumCbP2 = 0.0, sumCbTP = 0.0
                gridCr.withUnsafeBufferPointer { crPtr in
                    gridCb.withUnsafeBufferPointer { cbPtr in
                        let base = oy * gridW + ox
                        for pt in activePoints {
                            let idx = base + pt.ty * gridW + pt.tx
                            let pCr = Double(crPtr[idx])
                            let pCb = Double(cbPtr[idx])
                            sumCrP += pCr
                            sumCrP2 += pCr * pCr
                            sumCrTP += pCr * pt.crZero
                            sumCbP += pCb
                            sumCbP2 += pCb * pCb
                            sumCbTP += pCb * pt.cbZero
                        }
                    }
                }

                let varCr = max(0.0, sumCrP2 - (sumCrP * sumCrP) / Double(activeCount))
                let varCb = max(0.0, sumCbP2 - (sumCbP * sumCbP) / Double(activeCount))
                let cVarSum = varCr + varCb
                let minPatchCRMS = max(8.0, cRMS * 0.28)
                let minPatchCVar = max(cMinVariance, minPatchCRMS * minPatchCRMS * Double(activeCount))
                let chromaScore: Double
                if cVarSum < minPatchCVar {
                    chromaScore = 0.0
                } else {
                    let rawChroma = (sumCrTP + sumCbTP) / (cNorm * cVarSum.squareRoot())
                    chromaScore = rawChroma.isFinite ? rawChroma : 0.0
                }

                var effectiveStruct = structScore
                if chromaScore >= 0.55 && abs(rawGrad) >= 0.42 {
                    // 彩色图形跨深浅主题时边界极性翻转，只要色相高度一致即放行梯度与亮度绝对值
                    let rescuedGrad = abs(rawGrad)
                    let rescuedLuma = tNorm > 1e-4 ? abs(rawLuma) : 0.0
                    let rescued = max(rescuedGrad, 0.50 * rescuedGrad + 0.50 * rescuedLuma)
                    effectiveStruct = max(effectiveStruct, rescued)
                }

                if chromaScore >= 0.35 {
                    return min(1.0, effectiveStruct * (0.88 + 0.12 * min(1.0, chromaScore + 0.10)))
                } else if chromaScore <= 0.15 {
                    return min(effectiveStruct * 0.55, 0.45)
                } else {
                    let t = (chromaScore - 0.15) / 0.20
                    let mult = 0.55 + t * (0.92 - 0.55)
                    return effectiveStruct * mult
                }
            }

            var factorBestScore = -1.0
            var factorBestOx = 0
            var factorBestOy = 0

            @inline(__always)
            func recordFactorBest(ox: Int, oy: Int, sc: Double) {
                if sc > factorBestScore + 1e-6 {
                    factorBestScore = sc
                    factorBestOx = ox
                    factorBestOy = oy
                } else if abs(sc - factorBestScore) <= 1e-6 {
                    if oy < factorBestOy || (oy == factorBestOy && ox < factorBestOx) {
                        factorBestScore = sc
                        factorBestOx = ox
                        factorBestOy = oy
                    }
                }
            }

            if maxOx > 24 || maxOy > 24 {
                struct Peak { let ox: Int; let oy: Int; let score: Double }
                var peaks: [Peak] = []

                func pushPeak(ox: Int, oy: Int, sc: Double) {
                    guard sc > 0.1 else { return }
                    // 空间非极大值抑制（NMS）：避免单块干扰图标占满全部峰值槽位
                    var replacedIdx: Int? = nil
                    for i in 0..<peaks.count {
                        let dx = abs(peaks[i].ox - ox)
                        let dy = abs(peaks[i].oy - oy)
                        if dx <= nmsDist && dy <= nmsDist {
                            if sc > peaks[i].score + 1e-6 {
                                replacedIdx = i
                                break
                            } else {
                                return
                            }
                        }
                    }
                    if let idx = replacedIdx {
                        peaks[idx] = Peak(ox: ox, oy: oy, score: sc)
                    } else if peaks.count < 8 {
                        peaks.append(Peak(ox: ox, oy: oy, score: sc))
                    } else if let minIdx = peaks.indices.min(by: {
                        if peaks[$0].score != peaks[$1].score { return peaks[$0].score < peaks[$1].score }
                        if peaks[$0].oy != peaks[$1].oy { return peaks[$0].oy > peaks[$1].oy }
                        return peaks[$0].ox > peaks[$1].ox
                    }), sc > peaks[minIdx].score + 1e-6 {
                        peaks[minIdx] = Peak(ox: ox, oy: oy, score: sc)
                    }
                    peaks.sort {
                        if abs($0.score - $1.score) > 1e-6 { return $0.score > $1.score }
                        if $0.oy != $1.oy { return $0.oy < $1.oy }
                        return $0.ox < $1.ox
                    }
                }

                var oy = 0
                while oy <= maxOy {
                    var ox = 0
                    while ox <= maxOx {
                        pushPeak(ox: ox, oy: oy, sc: scoreAt(ox: ox, oy: oy))
                        ox += 2
                    }
                    if maxOx % 2 == 1 {
                        pushPeak(ox: maxOx, oy: oy, sc: scoreAt(ox: maxOx, oy: oy))
                    }
                    oy += 2
                }
                if maxOy % 2 == 1 {
                    var ox = 0
                    while ox <= maxOx {
                        pushPeak(ox: ox, oy: maxOy, sc: scoreAt(ox: ox, oy: maxOy))
                        ox += 2
                    }
                    if maxOx % 2 == 1 {
                        pushPeak(ox: maxOx, oy: maxOy, sc: scoreAt(ox: maxOx, oy: maxOy))
                    }
                }

                for peak in peaks {
                    let y0 = max(0, peak.oy - 2), y1 = min(maxOy, peak.oy + 2)
                    let x0 = max(0, peak.ox - 2), x1 = min(maxOx, peak.ox + 2)
                    for fy in y0...y1 {
                        for fx in x0...x1 {
                            recordFactorBest(ox: fx, oy: fy, sc: scoreAt(ox: fx, oy: fy))
                        }
                    }
                }
            } else {
                for oy in 0...maxOy {
                    for ox in 0...maxOx {
                        recordFactorBest(ox: ox, oy: oy, sc: scoreAt(ox: ox, oy: oy))
                    }
                }
            }

            if factorBestScore > bestScore + 1e-6 {
                // 亚像素抛物线拟合精修（偏移夹紧至 [-0.5, +0.5] 模板像素）
                var subX = Double(factorBestOx)
                var subY = Double(factorBestOy)
                if factorBestOx > 0 && factorBestOx < maxOx {
                    let l = scoreAt(ox: factorBestOx - 1, oy: factorBestOy)
                    let c = factorBestScore
                    let r = scoreAt(ox: factorBestOx + 1, oy: factorBestOy)
                    let denom = l - 2.0 * c + r
                    if l > 0 && r > 0 && denom < -1e-6 {
                        subX += max(-0.5, min(0.5, 0.5 * (l - r) / denom))
                    }
                }
                if factorBestOy > 0 && factorBestOy < maxOy {
                    let u = scoreAt(ox: factorBestOx, oy: factorBestOy - 1)
                    let c = factorBestScore
                    let d = scoreAt(ox: factorBestOx, oy: factorBestOy + 1)
                    let denom = u - 2.0 * c + d
                    if u > 0 && d > 0 && denom < -1e-6 {
                        subY += max(-0.5, min(0.5, 0.5 * (u - d) / denom))
                    }
                }

                bestScore = factorBestScore
                let rect = CGRect(
                    x: rx0 + subX * s,
                    y: ry0 + subY * s,
                    width: Double(tw) * s,
                    height: Double(th) * s
                )
                bestResult = TemplateMatchResult(rect: rect, score: factorBestScore, matchedScale: factor)
            }
        }

        if polishScale, factors.count > 1, let best = bestResult {
            let pad = 8.0 * workBaseScale
            let localROI = best.rect.insetBy(dx: -pad, dy: -pad).intersection(clipped)
            if !localROI.isNull, !localROI.isEmpty,
               let polished = matchCore(
                template: template,
                in: frame,
                roi: localROI,
                baseScale: baseScale,
                scaleFactors: [best.matchedScale * 0.96, best.matchedScale * 1.04],
                allowInvert: allowInvert,
                polishScale: false
               ),
               polished.score > best.score + 1e-6 {
                return polished
            }
        }

        // 原生分辨率复核：同一块区域自匹配应该接近 1.0，粗搜降采样会把它压到 ~0.7
        if let best = bestResult,
           let refined = nativeRefine(template: template, in: frame, rect: best.rect, allowInvert: allowInvert),
           refined.score > best.score {
            return refined
        }
        return bestResult
    }

    /// 在命中位置按**原生分辨率**复核一次，避免粗搜时的降采样把文字细节抹平、
    /// 导致同一块区域自匹配只有 0.7 左右（阈值就没法定在 0.8 以上）。
    /// 只在最终命中框上做一次，代价是 O(框面积)，可以忽略。
    private static func nativeRefine(
        template: TemplateImage,
        in frame: ScreenFrame,
        rect: CGRect,
        allowInvert: Bool
    ) -> TemplateMatchResult? {
        let bx = Int(rect.minX.rounded())
        let by = Int(rect.minY.rounded())
        let w = max(1, Int(rect.width.rounded()))
        let h = max(1, Int(rect.height.rounded()))
        // 粗搜命中的位置可能有 1~2px 偏差，在原生分辨率下按 ±2px 精修一遍，
        // 否则文字边缘错位会把相似度压下去
        var bestRect: CGRect? = nil
        var bestScore = -1.0
        for dy in -6...6 {
            for dx in -6...6 {
                let x0 = bx + dx
                let y0 = by + dy
                guard x0 >= 0, y0 >= 0, x0 + w <= frame.width, y0 + h <= frame.height else { continue }
                guard let score = nativeNCC(template: template, in: frame, x0: x0, y0: y0, w: w, h: h, allowInvert: allowInvert) else { continue }
                if score > bestScore {
                    bestScore = score
                    bestRect = CGRect(x: Double(x0), y: Double(y0), width: Double(w), height: Double(h))
                }
            }
        }
        guard let found = bestRect, bestScore > 0 else { return nil }
        return TemplateMatchResult(
            rect: found,
            score: min(1.0, bestScore),
            matchedScale: Double(w) / Double(template.width)
        )
    }

    /// 在给定整数位置按原生分辨率算一次 ZNCC
    private static func nativeNCC(
        template: TemplateImage,
        in frame: ScreenFrame,
        x0: Int,
        y0: Int,
        w: Int,
        h: Int,
        allowInvert: Bool
    ) -> Double? {

        let tw = template.width
        let th = template.height
        guard tw > 1, th > 1 else { return nil }

        var frameLuma = [Double](repeating: 0, count: w * h)
        frame.pixels.withUnsafeBufferPointer { p in
            for yy in 0..<h {
                for xx in 0..<w {
                    let base = ((y0 + yy) * frame.width + (x0 + xx)) * 4
                    let r = Double(p[base])
                    let g = Double(p[base + 1])
                    let b = Double(p[base + 2])
                    frameLuma[yy * w + xx] = 0.299 * r + 0.587 * g + 0.114 * b
                }
            }
        }

        // 模板双线性重采样到命中框尺寸；同尺寸时等价于原样比较
        var tplLuma = [Double](repeating: 0, count: w * h)
        for yy in 0..<h {
            let sy = (Double(yy) + 0.5) * Double(th) / Double(h) - 0.5
            let y0i = max(0, min(th - 1, Int(sy.rounded(.down))))
            let y1i = min(th - 1, y0i + 1)
            let fy = max(0.0, min(1.0, sy - Double(y0i)))
            for xx in 0..<w {
                let sx = (Double(xx) + 0.5) * Double(tw) / Double(w) - 0.5
                let x0i = max(0, min(tw - 1, Int(sx.rounded(.down))))
                let x1i = min(tw - 1, x0i + 1)
                let fx = max(0.0, min(1.0, sx - Double(x0i)))
                let v00 = Double(template.luma[y0i * tw + x0i])
                let v10 = Double(template.luma[y0i * tw + x1i])
                let v01 = Double(template.luma[y1i * tw + x0i])
                let v11 = Double(template.luma[y1i * tw + x1i])
                let top = v00 * (1 - fx) + v10 * fx
                let bottom = v01 * (1 - fx) + v11 * fx
                tplLuma[yy * w + xx] = top * (1 - fy) + bottom * fy
            }
        }

        let count = Double(w * h)
        var sumF = 0.0, sumT = 0.0
        for i in 0..<(w * h) { sumF += frameLuma[i]; sumT += tplLuma[i] }
        let meanF = sumF / count
        let meanT = sumT / count

        var sumFT = 0.0, sumFF = 0.0, sumTT = 0.0
        for i in 0..<(w * h) {
            let df = frameLuma[i] - meanF
            let dt = tplLuma[i] - meanT
            sumFT += df * dt
            sumFF += df * df
            sumTT += dt * dt
        }
        guard sumFF > 1e-6, sumTT > 1e-6 else { return nil }

        let raw = sumFT / (sumFF.squareRoot() * sumTT.squareRoot())
        guard raw.isFinite else { return nil }
        let score = allowInvert ? abs(raw) : raw
        return score > 0 ? min(1.0, score) : nil
    }

    /// 全屏/大区域多候选粗到精匹配（供图 1 作为模板锚点时，返回多个分离候选以便阶段二跳过干扰项）。
    public static func matchCandidates(
        template: TemplateImage,
        in frame: ScreenFrame,
        roi: CGRect,
        baseScale: Double,
        minScore: Double = 0.72,
        scaleFactors: [Double] = TemplateMatcher.defaultFullScreenScales,
        allowInvert: Bool = false,
        maxCandidates: Int = 8
    ) -> [TemplateMatchResult] {
        guard frame.width > 0, frame.height > 0,
              baseScale.isFinite, baseScale > 0 else { return [] }

        let frameBounds = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
        let clipped = roi.intersection(frameBounds)
        guard !clipped.isNull, !clipped.isEmpty else { return [] }

        let logicalW = clipped.width / baseScale
        let logicalH = clipped.height / baseScale
        let factors = scaleFactors.isEmpty ? [1.0] : scaleFactors

        // 小 ROI 或小模板直接全分辨率匹配即可
        if (logicalW <= 320 && logicalH <= 240) || template.width < 16 || template.height < 16 {
            if let hit = match(
                template: template, in: frame, roi: clipped,
                baseScale: baseScale, scaleFactors: factors, allowInvert: allowInvert
            ), hit.score >= minScore {
                return [hit]
            }
            return []
        }

        // 大区域（全屏）：自适应将粗扫模板降采样到最长边 <= 16px，同时限制粗扫全帧网格最长边 <= 720px，
        // 并保证最小粗模板边长 >= 10px，避免小尺寸彩色/局部图形特征在粗金字塔中被完全压平。
        let coarseMaxTplSide = 16
        let (coarseTpl, coarseRatio): (TemplateImage, Double) = {
            if let down = downsampleTemplate(template, maxSide: coarseMaxTplSide) {
                return down
            }
            return (template, 1.0)
        }()

        let ix0 = max(0, Int(clipped.minX.rounded(.down)))
        let iy0 = max(0, Int(clipped.minY.rounded(.down)))
        let ix1 = min(frame.width, Int(clipped.maxX.rounded(.up)))
        let iy1 = min(frame.height, Int(clipped.maxY.rounded(.up)))
        let rw = ix1 - ix0
        let rh = iy1 - iy0
        guard rw >= 4, rh >= 4 else { return [] }

        let (roiLuma, sat) = buildROILumaAndSAT(frame: frame, ix0: ix0, iy0: iy0, rw: rw, rh: rh)
        let rx0 = clipped.minX
        let ry0 = clipped.minY
        let relRx0 = rx0 - Double(ix0)
        let relRy0 = ry0 - Double(iy0)

        typealias CoarsePoint = (tx: Int, ty: Int, tZero: Double, crZero: Double, cbZero: Double)
        func buildCoarseStats(_ tpl: TemplateImage) -> (
            points: [CoarsePoint],
            grad: TemplateGradientFeatures,
            tNorm: Double,
            cNorm: Double,
            cRMS: Double
        )? {
            let count = tpl.width * tpl.height
            let hasChroma = (tpl.cr != nil && tpl.cb != nil)
            var pts: [CoarsePoint] = []
            pts.reserveCapacity(count)
            var sumY = 0.0, sumCr = 0.0, sumCb = 0.0
            for ty in 0..<tpl.height {
                for tx in 0..<tpl.width {
                    let idx = ty * tpl.width + tx
                    if let m = tpl.alphaMask, m[idx] == 0 { continue }
                    let y = Double(tpl.luma[idx])
                    let cr = hasChroma ? Double(tpl.cr![idx]) : 0.0
                    let cb = hasChroma ? Double(tpl.cb![idx]) : 0.0
                    pts.append((tx, ty, y, cr, cb))
                    sumY += y
                    sumCr += cr
                    sumCb += cb
                }
            }
            let n = pts.count
            guard n >= 9 else { return nil }
            let mY = sumY / Double(n)
            let mCr = sumCr / Double(n)
            let mCb = sumCb / Double(n)
            var tSq = 0.0, cSq = 0.0
            for i in 0..<n {
                let dY = pts[i].tZero - mY
                let dCr = hasChroma ? (pts[i].crZero - mCr) : 0.0
                let dCb = hasChroma ? (pts[i].cbZero - mCb) : 0.0
                pts[i] = (pts[i].tx, pts[i].ty, dY, dCr, dCb)
                tSq += dY * dY
                cSq += dCr * dCr + dCb * dCb
            }
            let tNorm = tSq.squareRoot()
            let grad = buildTemplateGradientFeatures(tpl, maxSparsePoints: 64)
            guard (grad.sparsePoints.count >= 8 && grad.sparseGradNorm >= 12.0) || tNorm > 1e-4 else { return nil }
            let cNorm = cSq.squareRoot()
            let cRMS = cNorm / Double(n).squareRoot()
            return (pts, grad, tNorm, cNorm, cRMS)
        }

        guard let baseStats = buildCoarseStats(coarseTpl) else { return [] }
        let isChromatic = (coarseTpl.cr != nil && coarseTpl.cb != nil && baseStats.cRMS >= 12.0)
        let chromaBuffers: (roiCr: [Double], satCr: [Double], roiCb: [Double], satCb: [Double])? = isChromatic
            ? buildROIChromaAndSAT(frame: frame, ix0: ix0, iy0: iy0, rw: rw, rh: rh)
            : nil

        let coarseMinScore = max(0.28, minScore - 0.34)
        let nmsDistPx = Double(max(template.width, template.height)) * baseScale * 0.75

        struct CoarsePeak {
            let centerX: Double
            let centerY: Double
            let factor: Double
            let score: Double
        }
        var coarsePeaks: [CoarsePeak] = []

        for factor in factors {
            guard factor.isFinite, factor > 0 else { continue }
            var sCoarse = baseScale * factor * coarseRatio
            // 若粗模板原本较小但画面很大，保护粗网格最长边 <= 720 且粗模板最长边 >= 10
            let estMaxGrid = max(clipped.width, clipped.height) / sCoarse
            var scanTpl = coarseTpl
            var scanPoints = baseStats.points
            var scanGrad = baseStats.grad
            var scanNorm = baseStats.tNorm
            var scanCNorm = baseStats.cNorm
            if estMaxGrid > 720 {
                let extra = estMaxGrid / 720.0
                let targetMax = max(10, Int((Double(max(coarseTpl.width, coarseTpl.height)) / extra).rounded(.down)))
                if let extraDown = downsampleTemplate(coarseTpl, maxSide: targetMax),
                   let extraStats = buildCoarseStats(extraDown.template) {
                    scanTpl = extraDown.template
                    scanPoints = extraStats.points
                    scanGrad = extraStats.grad
                    scanNorm = extraStats.tNorm
                    scanCNorm = extraStats.cNorm
                    sCoarse *= extraDown.ratio
                }
            }

            let scanCount = scanPoints.count
            let gridW = Int((clipped.width / sCoarse).rounded(.down))
            let gridH = Int((clipped.height / sCoarse).rounded(.down))
            guard gridW >= scanTpl.width, gridH >= scanTpl.height else { continue }

            let grid = sampleGrid(
                roiLuma: roiLuma, sat: sat, rw: rw, rh: rh,
                relRx0: relRx0, relRy0: relRy0, step: sCoarse, width: gridW, height: gridH
            )
            let useGradCoarse = (scanTpl.width >= 5 && scanTpl.height >= 5 && scanGrad.sparsePoints.count >= 8 && scanGrad.sparseGradNorm >= 12.0)
            let gradField: (gx: [Float], gy: [Float], satGradSq: [Double])? = useGradCoarse
                ? computeSmoothedSobel(grid: grid, width: gridW, height: gridH)
                : nil
            let gridCr: [Float]
            let gridCb: [Float]
            if isChromatic, let cb = chromaBuffers {
                gridCr = sampleGrid(
                    roiLuma: cb.roiCr, sat: cb.satCr, rw: rw, rh: rh,
                    relRx0: relRx0, relRy0: relRy0, step: sCoarse, width: gridW, height: gridH
                )
                gridCb = sampleGrid(
                    roiLuma: cb.roiCb, sat: cb.satCb, rw: rw, rh: rh,
                    relRx0: relRx0, relRy0: relRy0, step: sCoarse, width: gridW, height: gridH
                )
            } else {
                gridCr = []
                gridCb = []
            }

            let maxOx = gridW - scanTpl.width
            let maxOy = gridH - scanTpl.height
            let minVar = 8.0 * Double(scanCount)
            let minGradVar = 12.0 * Double(max(1, scanGrad.validCount))
            let minCoarsePatchCRMS = max(8.0, baseStats.cRMS * 0.25)
            let cMinVar = minCoarsePatchCRMS * minCoarsePatchCRMS * Double(scanCount)
            let useChromaScan = isChromatic && scanCNorm > 1e-4 && !gridCr.isEmpty && !gridCb.isEmpty
            let satW = gridW + 1

            for oy in stride(from: 0, through: maxOy, by: 2) {
                for ox in stride(from: 0, through: maxOx, by: 2) {
                    let structScore: Double
                    if let gf = gradField {
                        var dot = 0.0
                        gf.gx.withUnsafeBufferPointer { gxPtr in
                            gf.gy.withUnsafeBufferPointer { gyPtr in
                                let base = oy * gridW + ox
                                for pt in scanGrad.sparsePoints {
                                    let idx = base + pt.ty * gridW + pt.tx
                                    dot += pt.gx * Double(gxPtr[idx]) + pt.gy * Double(gyPtr[idx])
                                }
                            }
                        }

                        let pGradSq: Double
                        if let coords = scanGrad.validInteriorCoords {
                            var sumSq = 0.0
                            gf.gx.withUnsafeBufferPointer { gxPtr in
                                gf.gy.withUnsafeBufferPointer { gyPtr in
                                    let base = oy * gridW + ox
                                    for c in coords {
                                        let idx = base + c.ty * gridW + c.tx
                                        let vx = Double(gxPtr[idx])
                                        let vy = Double(gyPtr[idx])
                                        sumSq += vx * vx + vy * vy
                                    }
                                }
                            }
                            pGradSq = sumSq
                        } else {
                            let gx0 = ox + 1
                            let gy0 = oy + 1
                            let gx1 = ox + scanTpl.width - 1
                            let gy1 = oy + scanTpl.height - 1
                            pGradSq = gf.satGradSq[gy1 * satW + gx1]
                                - gf.satGradSq[gy0 * satW + gx1]
                                - gf.satGradSq[gy1 * satW + gx0]
                                + gf.satGradSq[gy0 * satW + gx0]
                        }

                        guard pGradSq >= minGradVar else { continue }
                        let rawGrad = dot / (scanGrad.sparseGradNorm * pGradSq.squareRoot())
                        guard rawGrad.isFinite else { continue }
                        structScore = (allowInvert || isChromatic) ? abs(rawGrad) : rawGrad
                    } else {
                        guard scanNorm > 1e-4 else { continue }
                        var sumP = 0.0, sumP2 = 0.0, sumTP = 0.0
                        grid.withUnsafeBufferPointer { gPtr in
                            let base = oy * gridW + ox
                            for pt in scanPoints {
                                let p = Double(gPtr[base + pt.ty * gridW + pt.tx])
                                sumP += p
                                sumP2 += p * p
                                sumTP += p * pt.tZero
                            }
                        }
                        let varSum = sumP2 - (sumP * sumP) / Double(scanCount)
                        guard varSum >= minVar else { continue }
                        let raw = sumTP / (scanNorm * varSum.squareRoot())
                        guard raw.isFinite else { continue }
                        structScore = allowInvert ? abs(raw) : raw
                    }

                    let sc: Double
                    if useChromaScan {
                        guard structScore >= 0.25 else { continue }
                        var sumCrP = 0.0, sumCrP2 = 0.0, sumCrTP = 0.0
                        var sumCbP = 0.0, sumCbP2 = 0.0, sumCbTP = 0.0
                        gridCr.withUnsafeBufferPointer { crPtr in
                            gridCb.withUnsafeBufferPointer { cbPtr in
                                let base = oy * gridW + ox
                                for pt in scanPoints {
                                    let idx = base + pt.ty * gridW + pt.tx
                                    let pCr = Double(crPtr[idx])
                                    let pCb = Double(cbPtr[idx])
                                    sumCrP += pCr
                                    sumCrP2 += pCr * pCr
                                    sumCrTP += pCr * pt.crZero
                                    sumCbP += pCb
                                    sumCbP2 += pCb * pCb
                                    sumCbTP += pCb * pt.cbZero
                                }
                            }
                        }
                        let varCr = max(0.0, sumCrP2 - (sumCrP * sumCrP) / Double(scanCount))
                        let varCb = max(0.0, sumCbP2 - (sumCbP * sumCbP) / Double(scanCount))
                        let cVarSum = varCr + varCb
                        let chromaScore: Double
                        if cVarSum < cMinVar {
                            chromaScore = 0.0
                        } else {
                            let rawChroma = (sumCrTP + sumCbTP) / (scanCNorm * cVarSum.squareRoot())
                            chromaScore = rawChroma.isFinite ? rawChroma : 0.0
                        }
                        if chromaScore < 0.18 {
                            sc = min(structScore * 0.5, 0.32)
                        } else {
                            sc = 0.60 * structScore + 0.40 * min(1.0, chromaScore + 0.10)
                        }
                    } else {
                        sc = structScore
                    }
                    guard sc >= coarseMinScore else { continue }

                    let cx = rx0 + (Double(ox) + Double(scanTpl.width) * 0.5) * sCoarse
                    let cy = ry0 + (Double(oy) + Double(scanTpl.height) * 0.5) * sCoarse

                    var merged = false
                    for i in 0..<coarsePeaks.count {
                        if hypot(coarsePeaks[i].centerX - cx, coarsePeaks[i].centerY - cy) <= nmsDistPx {
                            if sc > coarsePeaks[i].score + 1e-6 {
                                coarsePeaks[i] = CoarsePeak(centerX: cx, centerY: cy, factor: factor, score: sc)
                            }
                            merged = true
                            break
                        }
                    }
                    if !merged {
                        coarsePeaks.append(CoarsePeak(centerX: cx, centerY: cy, factor: factor, score: sc))
                    }
                }
            }
        }

        coarsePeaks.sort {
            if abs($0.score - $1.score) > 1e-6 { return $0.score > $1.score }
            if $0.centerY != $1.centerY { return $0.centerY < $1.centerY }
            return $0.centerX < $1.centerX
        }

        var refined: [TemplateMatchResult] = []
        let refineLimit = min(max(maxCandidates * 3, 20), 24)
        for peak in coarsePeaks.prefix(refineLimit) {
            let winW = Double(template.width) * baseScale * peak.factor * 1.6 + 20.0 * baseScale
            let winH = Double(template.height) * baseScale * peak.factor * 1.6 + 20.0 * baseScale
            let lx0 = (peak.centerX - winW * 0.5).rounded(.down)
            let ly0 = (peak.centerY - winH * 0.5).rounded(.down)
            let lx1 = (peak.centerX + winW * 0.5).rounded(.up)
            let ly1 = (peak.centerY + winH * 0.5).rounded(.up)
            let localROI = CGRect(x: lx0, y: ly0, width: max(4, lx1 - lx0), height: max(4, ly1 - ly0))
            let localFactors = [peak.factor * 0.91, peak.factor * 0.96, peak.factor, peak.factor * 1.04, peak.factor * 1.09]
            guard let hit = match(
                template: template, in: frame, roi: localROI,
                baseScale: baseScale, scaleFactors: localFactors, allowInvert: allowInvert
            ), hit.score >= minScore else {
                continue
            }

            let dup = refined.contains { existing in
                hypot(existing.rect.midX - hit.rect.midX, existing.rect.midY - hit.rect.midY) <= nmsDistPx
            }
            if !dup {
                refined.append(hit)
            }
        }

        refined.sort {
            if abs($0.score - $1.score) > 1e-6 { return $0.score > $1.score }
            if $0.rect.minY != $1.rect.minY { return $0.rect.minY < $1.rect.minY }
            return $0.rect.minX < $1.rect.minX
        }
        return Array(refined.prefix(maxCandidates))
    }

    // MARK: - 梯度方向特征提取（5-tap 高斯平滑 + 3x3 Sobel + O(1) 梯度能量积分图）

    private static func computeSmoothedSobel(
        grid: [Float],
        width: Int,
        height: Int
    ) -> (gx: [Float], gy: [Float], satGradSq: [Double]) {
        let count = width * height
        var gx = [Float](repeating: 0, count: count)
        var gy = [Float](repeating: 0, count: count)
        let satW = width + 1
        var satGradSq = [Double](repeating: 0, count: satW * (height + 1))

        guard width >= 3, height >= 3 else {
            return (gx, gy, satGradSq)
        }

        var hBlur = [Float](repeating: 0, count: count)
        var smooth = [Float](repeating: 0, count: count)

        // 可分离 5-tap 高斯平滑 [1, 4, 6, 4, 1] / 16：让步长=2 粗扫与跨 DPI 抗锯齿都不漏峰值
        grid.withUnsafeBufferPointer { src in
            hBlur.withUnsafeMutableBufferPointer { hb in
                for y in 0..<height {
                    let row = y * width
                    for x in 0..<width {
                        let xm2 = x > 1 ? x - 2 : 0
                        let xm1 = x > 0 ? x - 1 : 0
                        let xp1 = x + 1 < width ? x + 1 : width - 1
                        let xp2 = x + 2 < width ? x + 2 : width - 1
                        hb[row + x] = (src[row + xm2] + 4.0 * src[row + xm1] + 6.0 * src[row + x] + 4.0 * src[row + xp1] + src[row + xp2]) * 0.0625
                    }
                }
            }
        }

        hBlur.withUnsafeBufferPointer { hb in
            smooth.withUnsafeMutableBufferPointer { sm in
                for y in 0..<height {
                    let ym2 = (y > 1 ? y - 2 : 0) * width
                    let ym1 = (y > 0 ? y - 1 : 0) * width
                    let y0 = y * width
                    let yp1 = (y + 1 < height ? y + 1 : height - 1) * width
                    let yp2 = (y + 2 < height ? y + 2 : height - 1) * width
                    for x in 0..<width {
                        sm[y0 + x] = (hb[ym2 + x] + 4.0 * hb[ym1 + x] + 6.0 * hb[y0 + x] + 4.0 * hb[yp1 + x] + hb[yp2 + x]) * 0.0625
                    }
                }
            }
        }

        smooth.withUnsafeBufferPointer { sm in
            for y in 0..<height {
                let sRow = (y + 1) * satW
                let prevSRow = y * satW
                var rowSum = 0.0

                if y >= 1 && y < height - 1 {
                    let rPrev = (y - 1) * width
                    let rCurr = y * width
                    let rNext = (y + 1) * width
                    for x in 0..<width {
                        if x >= 1 && x < width - 1 {
                            let sx = (sm[rPrev + x + 1] + 2.0 * sm[rCurr + x + 1] + sm[rNext + x + 1])
                                   - (sm[rPrev + x - 1] + 2.0 * sm[rCurr + x - 1] + sm[rNext + x - 1])
                            let sy = (sm[rNext + x - 1] + 2.0 * sm[rNext + x] + sm[rNext + x + 1])
                                   - (sm[rPrev + x - 1] + 2.0 * sm[rPrev + x] + sm[rPrev + x + 1])
                            gx[rCurr + x] = sx
                            gy[rCurr + x] = sy
                            rowSum += Double(sx) * Double(sx) + Double(sy) * Double(sy)
                        }
                        satGradSq[sRow + x + 1] = satGradSq[prevSRow + x + 1] + rowSum
                    }
                } else {
                    for x in 0..<width {
                        satGradSq[sRow + x + 1] = satGradSq[prevSRow + x + 1]
                    }
                }
            }
        }

        return (gx, gy, satGradSq)
    }

    private static func buildTemplateGradientFeatures(_ tpl: TemplateImage, maxSparsePoints: Int) -> TemplateGradientFeatures {
        let tw = tpl.width
        let th = tpl.height
        guard tw >= 5, th >= 5 else {
            return TemplateGradientFeatures(sparsePoints: [], validInteriorCoords: nil, validCount: 0, sparseGradNorm: 0)
        }

        // 若含透明掩码，平滑时屏蔽掉 mask == 0 像素，防止透明边界的零值污染前景边缘梯度
        let filteredLuma: [Float]
        if let mask = tpl.alphaMask {
            var filled = tpl.luma
            for y in 0..<th {
                let row = y * tw
                for x in 0..<tw {
                    let idx = row + x
                    if mask[idx] != 0 { continue }
                    var sum = 0.0 as Float
                    var cnt = 0
                    for dy in -1...1 {
                        let ny = y + dy
                        guard ny >= 0, ny < th else { continue }
                        for dx in -1...1 {
                            let nx = x + dx
                            guard nx >= 0, nx < tw else { continue }
                            let nIdx = ny * tw + nx
                            if mask[nIdx] != 0 {
                                sum += tpl.luma[nIdx]
                                cnt += 1
                            }
                        }
                    }
                    if cnt > 0 {
                        filled[idx] = sum / Float(cnt)
                    }
                }
            }
            filteredLuma = filled
        } else {
            filteredLuma = tpl.luma
        }

        let (gx, gy, _) = computeSmoothedSobel(grid: filteredLuma, width: tw, height: th)
        var validCoords: [(tx: Int, ty: Int)]? = tpl.alphaMask != nil ? [] : nil
        var allEdges: [(tx: Int, ty: Int, gx: Double, gy: Double, mag: Double, magSq: Double)] = []
        allEdges.reserveCapacity((tw - 2) * (th - 2))

        var maxMag = 0.0
        var validCount = 0

        for ty in 1..<(th - 1) {
            for tx in 1..<(tw - 1) {
                if let mask = tpl.alphaMask {
                    var ok = true
                    for dy in -1...1 {
                        let r = (ty + dy) * tw
                        for dx in -1...1 where mask[r + tx + dx] == 0 {
                            ok = false
                            break
                        }
                        if !ok { break }
                    }
                    if !ok { continue }
                    validCoords?.append((tx, ty))
                }
                validCount += 1
                let idx = ty * tw + tx
                let vx = Double(gx[idx])
                let vy = Double(gy[idx])
                let magSq = vx * vx + vy * vy
                let mag = magSq.squareRoot()
                if mag > maxMag { maxMag = mag }
                allEdges.append((tx, ty, vx, vy, mag, magSq))
            }
        }

        let magCutoff = max(4.0, maxMag * 0.12)
        let strong = allEdges
            .filter { $0.mag >= magCutoff }
            .sorted { a, b in
                if abs(a.mag - b.mag) > 1e-6 { return a.mag > b.mag }
                if a.ty != b.ty { return a.ty < b.ty }
                return a.tx < b.tx
            }
            .prefix(maxSparsePoints)

        var sparseSq = 0.0
        var pts: [GradPoint] = []
        pts.reserveCapacity(strong.count)
        for item in strong {
            sparseSq += item.magSq
            pts.append(GradPoint(tx: item.tx, ty: item.ty, gx: item.gx, gy: item.gy))
        }

        return TemplateGradientFeatures(
            sparsePoints: pts,
            validInteriorCoords: validCoords,
            validCount: validCount,
            sparseGradNorm: sparseSq.squareRoot()
        )
    }

    /// 自适应盒式均值降采样：将模板缩放到最长边不超过 `maxSide`，返回降采样后的模板与原/新像素比例 `ratio`。
    private static func downsampleTemplate(_ tpl: TemplateImage, maxSide: Int) -> (template: TemplateImage, ratio: Double)? {
        let longest = max(tpl.width, tpl.height)
        guard longest > maxSide, maxSide >= 4 else { return nil }
        let ratio = Double(longest) / Double(maxSide)
        let nw = max(4, Int((Double(tpl.width) / ratio).rounded()))
        let nh = max(4, Int((Double(tpl.height) / ratio).rounded()))
        let rx = Double(tpl.width) / Double(nw)
        let ry = Double(tpl.height) / Double(nh)

        var luma = [Float](repeating: 0, count: nw * nh)
        var cr = tpl.cr != nil ? [Float](repeating: 0, count: nw * nh) : nil
        var cb = tpl.cb != nil ? [Float](repeating: 0, count: nw * nh) : nil
        var mask = tpl.alphaMask != nil ? [UInt8](repeating: 0, count: nw * nh) : nil

        for y in 0..<nh {
            let sy0 = max(0, Int((Double(y) * ry).rounded(.down)))
            let sy1 = min(tpl.height, max(sy0 + 1, Int((Double(y + 1) * ry).rounded(.up))))
            for x in 0..<nw {
                let sx0 = max(0, Int((Double(x) * rx).rounded(.down)))
                let sx1 = min(tpl.width, max(sx0 + 1, Int((Double(x + 1) * rx).rounded(.up))))

                var sum: Double = 0
                var sumCr: Double = 0
                var sumCb: Double = 0
                var activeCnt = 0
                var totalCnt = 0
                for sy in sy0..<sy1 {
                    let row = sy * tpl.width
                    for sx in sx0..<sx1 {
                        let idx = row + sx
                        totalCnt += 1
                        if let srcMask = tpl.alphaMask {
                            if srcMask[idx] != 0 {
                                sum += Double(tpl.luma[idx])
                                if let srcCr = tpl.cr, let srcCb = tpl.cb {
                                    sumCr += Double(srcCr[idx])
                                    sumCb += Double(srcCb[idx])
                                }
                                activeCnt += 1
                            }
                        } else {
                            sum += Double(tpl.luma[idx])
                            if let srcCr = tpl.cr, let srcCb = tpl.cb {
                                sumCr += Double(srcCr[idx])
                                sumCb += Double(srcCb[idx])
                            }
                            activeCnt += 1
                        }
                    }
                }
                let dstIdx = y * nw + x
                if activeCnt > 0 && activeCnt * 2 >= totalCnt {
                    luma[dstIdx] = Float(sum / Double(activeCnt))
                    cr?[dstIdx] = Float(sumCr / Double(activeCnt))
                    cb?[dstIdx] = Float(sumCb / Double(activeCnt))
                    mask?[dstIdx] = 1
                } else {
                    mask?[dstIdx] = 0
                }
            }
        }
        let actualRatio = Double(tpl.width) / Double(nw)
        let out = TemplateImage(luma: luma, alphaMask: mask, cr: cr, cb: cb, width: nw, height: nh, scale: tpl.scale / actualRatio)
        return (out, actualRatio)
    }

    private static func buildROIChromaAndSAT(
        frame: ScreenFrame,
        ix0: Int,
        iy0: Int,
        rw: Int,
        rh: Int
    ) -> (roiCr: [Double], satCr: [Double], roiCb: [Double], satCb: [Double]) {
        let fw = frame.width
        let satW = rw + 1
        var roiCr = [Double](repeating: 0, count: rw * rh)
        var roiCb = [Double](repeating: 0, count: rw * rh)
        var satCr = [Double](repeating: 0, count: satW * (rh + 1))
        var satCb = [Double](repeating: 0, count: satW * (rh + 1))

        frame.pixels.withUnsafeBufferPointer { p in
            for y in 0..<rh {
                let fy = iy0 + y
                let lRow = y * rw
                let sRow = (y + 1) * satW
                let prevSRow = y * satW
                var rowSumCr = 0.0
                var rowSumCb = 0.0
                for x in 0..<rw {
                    let base = (fy * fw + (ix0 + x)) * 4
                    let r = Double(p[base])
                    let g = Double(p[base + 1])
                    let b = Double(p[base + 2])
                    let yLum = 0.299 * r + 0.587 * g + 0.114 * b
                    let cr = r - yLum
                    let cb = b - yLum
                    roiCr[lRow + x] = cr
                    roiCb[lRow + x] = cb
                    rowSumCr += cr
                    rowSumCb += cb
                    satCr[sRow + x + 1] = satCr[prevSRow + x + 1] + rowSumCr
                    satCb[sRow + x + 1] = satCb[prevSRow + x + 1] + rowSumCb
                }
            }
        }
        return (roiCr, satCr, roiCb, satCb)
    }

    private static func buildROILumaAndSAT(
        frame: ScreenFrame,
        ix0: Int,
        iy0: Int,
        rw: Int,
        rh: Int
    ) -> (luma: [Double], sat: [Double]) {
        let fw = frame.width
        let satW = rw + 1
        var luma = [Double](repeating: 0, count: rw * rh)
        var sat = [Double](repeating: 0, count: satW * (rh + 1))

        frame.pixels.withUnsafeBufferPointer { p in
            for y in 0..<rh {
                let fy = iy0 + y
                let lRow = y * rw
                let sRow = (y + 1) * satW
                let prevSRow = y * satW
                var rowSum = 0.0
                for x in 0..<rw {
                    let base = (fy * fw + (ix0 + x)) * 4
                    let lum = 0.299 * Double(p[base]) + 0.587 * Double(p[base + 1]) + 0.114 * Double(p[base + 2])
                    luma[lRow + x] = lum
                    rowSum += lum
                    sat[sRow + x + 1] = sat[prevSRow + x + 1] + rowSum
                }
            }
        }
        return (luma, sat)
    }

    private static func sampleGrid(
        roiLuma: [Double],
        sat: [Double],
        rw: Int,
        rh: Int,
        relRx0: Double,
        relRy0: Double,
        step: Double,
        width: Int,
        height: Int
    ) -> [Float] {
        var grid = [Float](repeating: 0, count: width * height)
        let maxX = rw - 1
        let maxY = rh - 1
        let satW = rw + 1

        // 缩小率较大（@1.5x / @2x / @3x）时用积分图做 O(1) 盒式抗混叠均值；1x 左右用双线性插值
        if step > 1.25 {
            grid.withUnsafeMutableBufferPointer { dst in
                for gy in 0..<height {
                    let sy0 = max(0, min(maxY, Int((relRy0 + Double(gy) * step).rounded(.down))))
                    let sy1 = max(sy0 + 1, min(rh, Int((relRy0 + Double(gy + 1) * step).rounded(.up))))
                    let row = gy * width
                    let sTop = sy0 * satW
                    let sBot = sy1 * satW

                    for gx in 0..<width {
                        let sx0 = max(0, min(maxX, Int((relRx0 + Double(gx) * step).rounded(.down))))
                        let sx1 = max(sx0 + 1, min(rw, Int((relRx0 + Double(gx + 1) * step).rounded(.up))))
                        let area = Double((sx1 - sx0) * (sy1 - sy0))
                        let sum = sat[sBot + sx1] - sat[sTop + sx1] - sat[sBot + sx0] + sat[sTop + sx0]
                        dst[row + gx] = Float(sum / area)
                    }
                }
            }
            return grid
        }

        roiLuma.withUnsafeBufferPointer { src in
            grid.withUnsafeMutableBufferPointer { dst in
                for gy in 0..<height {
                    let fy = min(Double(maxY), max(0.0, relRy0 + (Double(gy) + 0.5) * step - 0.5))
                    let y0 = Int(fy)
                    let y1 = min(maxY, y0 + 1)
                    let wy = fy - Double(y0)
                    let row = gy * width
                    let r0 = y0 * rw
                    let r1 = y1 * rw

                    for gx in 0..<width {
                        let fx = min(Double(maxX), max(0.0, relRx0 + (Double(gx) + 0.5) * step - 0.5))
                        let x0 = Int(fx)
                        let x1 = min(maxX, x0 + 1)
                        let wx = fx - Double(x0)

                        let v00 = src[r0 + x0]
                        let v10 = src[r0 + x1]
                        let v01 = src[r1 + x0]
                        let v11 = src[r1 + x1]

                        let top = v00 + (v10 - v00) * wx
                        let bot = v01 + (v11 - v01) * wx
                        dst[row + gx] = Float(top + (bot - top) * wy)
                    }
                }
            }
        }
        return grid
    }
}
