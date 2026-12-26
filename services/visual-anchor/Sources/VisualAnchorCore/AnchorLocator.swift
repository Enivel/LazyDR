import Foundation

/// 定位结果。
public struct AnchorMatch {
    /// 锚点（例如品牌图标）的像素 bbox
    public let anchor: ColorBlob
    /// 推导出的目标像素 bbox
    public let targetRect: CGRect
    /// 目标在全局屏幕坐标中的点（逻辑点）
    public let targetPoint: CGPoint
    /// 阶段一锚点得分（template 模式为 ZNCC，color 模式为形状综合分）
    public let anchorScore: Double?
    /// 校验得分；无 verify 规则时为 nil
    public let verifyScore: Double?
    /// 二次识图得分（template 模式为 ZNCC，blob 模式为形状综合分）；未启用时为 nil
    public let secondaryScore: Double?
    /// 本次定位使用的有效缩放因子（pxScale = k * frame.scale），供状态机内部计算偏移
    public let effectiveScale: Double
    /// 若定位过程自动触发了 @1x/@2x 模板倍率容错校准，记录校准后的锚点与图 2 倍率
    public let calibratedAnchorScale: Double?
    public let calibratedSecondaryScale: Double?

    public init(
        anchor: ColorBlob,
        targetRect: CGRect,
        targetPoint: CGPoint,
        anchorScore: Double? = nil,
        verifyScore: Double?,
        secondaryScore: Double?,
        effectiveScale: Double,
        calibratedAnchorScale: Double? = nil,
        calibratedSecondaryScale: Double? = nil
    ) {
        self.anchor = anchor
        self.targetRect = targetRect
        self.targetPoint = targetPoint
        self.anchorScore = anchorScore
        self.verifyScore = verifyScore
        self.secondaryScore = secondaryScore
        self.effectiveScale = effectiveScale
        self.calibratedAnchorScale = calibratedAnchorScale
        self.calibratedSecondaryScale = calibratedSecondaryScale
    }
}

/// 被淘汰的候选，附带原因。定位失败时应把这份列表交给用户看，
/// 而不是只回一句「没找到」—— 上一版就是因为只有一句「未找到」，排查花了非常多轮。
public struct RejectedCandidate {
    public let blob: ColorBlob
    public let reason: String
}

public struct LocateOutcome {
    public let match: AnchorMatch?
    public let candidates: [RejectedCandidate]
    public let blobCount: Int
    public let emptyReason: String?

    public init(match: AnchorMatch?, candidates: [RejectedCandidate], blobCount: Int, emptyReason: String? = nil) {
        self.match = match
        self.candidates = candidates
        self.blobCount = blobCount
        self.emptyReason = emptyReason
    }

    public var isHit: Bool { match != nil }

    /// 人可读的诊断摘要
    public func describe() -> String {
        if let m = match {
            let s = m.secondaryScore.map { String(format: " 二次=%.2f", $0) } ?? ""
            let v = m.verifyScore.map { String(format: " 校验=%.2f", $0) } ?? ""
            return String(format: "命中 bbox=(%.0f,%.0f %.0fx%.0f)%@%@ → 目标 (%.0f,%.0f)",
                          m.anchor.bbox.minX, m.anchor.bbox.minY,
                          m.anchor.bbox.width, m.anchor.bbox.height, s, v,
                          m.targetPoint.x, m.targetPoint.y)
        }
        if candidates.isEmpty {
            return emptyReason ?? "无候选：画面中没有符合颜色区间的像素"
        }
        let lines = candidates.prefix(4).map { c in
            String(format: "%.0fx%.0f(a=%d,r=%.2f,f=%.2f) %@",
                   c.blob.width, c.blob.height, c.blob.area,
                   c.blob.aspect, c.blob.fillRatio, c.reason)
        }
        return "无命中，\(blobCount) 个候选均被淘汰: " + lines.joined(separator: " | ")
    }
}

/// 定位器：把「找锚点 → 推导目标 → 校验」串起来。
///
/// 纯函数。给定同一帧和同一 spec，输出完全确定 —— 这是能被单测的前提。
public enum AnchorLocator {

    private enum RejectionStage: Int {
        case shape = 1
        case bounds = 2
        case verifyOrSecondary = 3
    }

    private struct RankedRejection {
        let candidate: RejectedCandidate
        let stage: RejectionStage
    }

    public static func locate(in frame: ScreenFrame, spec: AnchorSpec) -> LocateOutcome {
        var accepted: [(blob: ColorBlob, score: Double)] = []
        var rankedRejected: [RankedRejection] = []
        var totalCandidates = 0
        var emptyReason: String? = nil
        var calibratedAnchorScale: Double? = nil

        if spec.anchorMode == .template {
            guard let tpl = spec.loadedAnchorTemplate else {
                return LocateOutcome(match: nil, candidates: [], blobCount: 0, emptyReason: "无候选：图 1 锚点模板未加载")
            }
            let fullROI = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
            let minScore = spec.anchorMinScore ?? 0.72
            let allowInvert = spec.anchorAllowInvert ?? false
            var hits = TemplateMatcher.matchCandidates(
                template: tpl,
                in: frame,
                roi: fullROI,
                baseScale: frame.scale / tpl.scale,
                minScore: minScore,
                scaleFactors: TemplateMatcher.defaultFullScreenScales,
                allowInvert: allowInvert,
                maxCandidates: 8
            )
            if hits.isEmpty {
                let altTplScale: Double = tpl.scale >= 1.5 ? 1.0 : 2.0
                let altHits = TemplateMatcher.matchCandidates(
                    template: tpl,
                    in: frame,
                    roi: fullROI,
                    baseScale: frame.scale / altTplScale,
                    minScore: minScore,
                    scaleFactors: TemplateMatcher.defaultFullScreenScales,
                    allowInvert: allowInvert,
                    maxCandidates: 8
                )
                if !altHits.isEmpty {
                    hits = altHits
                    calibratedAnchorScale = altTplScale
                }
            }
            totalCandidates = hits.count
            if hits.isEmpty {
                emptyReason = String(format: "无候选：画面中未找到相似度 >= %.2f 的模板匹配", minScore)
            }
            for hit in hits {
                let area = max(1, Int((hit.rect.width * hit.rect.height).rounded()))
                accepted.append((ColorBlob(bbox: hit.rect, area: area), hit.score))
            }
        } else {
            guard spec.shape.minWidth <= spec.shape.maxWidth,
                  spec.shape.minHeight <= spec.shape.maxHeight,
                  spec.shape.minArea <= spec.shape.maxArea,
                  spec.shape.minAspect <= spec.shape.maxAspect else {
                return LocateOutcome(match: nil, candidates: [], blobCount: 0)
            }

            let blobs = ColorBlobDetector.blobs(in: frame, rule: spec.shape, color: spec.color)
            totalCandidates = blobs.count

            for blob in blobs {
                if let reason = rejectionReason(blob, spec.shape, scale: frame.scale) {
                    rankedRejected.append(RankedRejection(
                        candidate: RejectedCandidate(blob: blob, reason: reason),
                        stage: .shape
                    ))
                } else {
                    accepted.append((blob, score(blob, spec.shape, scale: frame.scale)))
                }
            }

            // 按得分降序；同分按左上坐标与面积确定性打破平局
            accepted.sort { a, b in
                if a.score != b.score { return a.score > b.score }
                if a.blob.bbox.minY != b.blob.bbox.minY { return a.blob.bbox.minY < b.blob.bbox.minY }
                if a.blob.bbox.minX != b.blob.bbox.minX { return a.blob.bbox.minX < b.blob.bbox.minX }
                return a.blob.area > b.blob.area
            }
        }

        func sortedRejections() -> [RejectedCandidate] {
            // 让真正进入二阶段/校验阶段的主候选优先出现在诊断前排，不被小噪点淹没
            return rankedRejected.sorted { a, b in
                if a.stage.rawValue != b.stage.rawValue { return a.stage.rawValue > b.stage.rawValue }
                if a.candidate.blob.area != b.candidate.blob.area { return a.candidate.blob.area > b.candidate.blob.area }
                if a.candidate.blob.bbox.minY != b.candidate.blob.bbox.minY {
                    return a.candidate.blob.bbox.minY < b.candidate.blob.bbox.minY
                }
                return a.candidate.blob.bbox.minX < b.candidate.blob.bbox.minX
            }.map(\.candidate)
        }

        for candidate in accepted {
            switch deriveAndVerify(candidate.blob, anchorScore: candidate.score, calibratedAnchorScale: calibratedAnchorScale, in: frame, spec: spec) {
            case .success(let match):
                return LocateOutcome(match: match, candidates: sortedRejections(), blobCount: totalCandidates)
            case .failure(let stage, let reason):
                rankedRejected.append(RankedRejection(
                    candidate: RejectedCandidate(blob: candidate.blob, reason: reason),
                    stage: stage
                ))
            }
        }

        return LocateOutcome(match: nil, candidates: sortedRejections(), blobCount: totalCandidates, emptyReason: emptyReason)
    }

    // MARK: - 形状筛选

    /// 形状约束统一按**逻辑点**比较。
    ///
    /// 这是让一份 spec 通吃 @1x/@2x 的关键：像素尺寸随 DPR 翻倍，
    /// 逻辑点尺寸不变，因此约束写在逻辑点里就与 DPR 无关。
    static func rejectionReason(_ b: ColorBlob, _ s: ShapeRule, scale: Double) -> String? {
        let wPt = b.width / scale
        let hPt = b.height / scale
        let areaPt = Double(b.area) / (scale * scale)

        if wPt < s.minWidth { return String(format: "宽度不足(%.0fpt<%.0fpt)", wPt, s.minWidth) }
        if wPt > s.maxWidth { return String(format: "宽度超限(%.0fpt>%.0fpt)", wPt, s.maxWidth) }
        if hPt < s.minHeight { return String(format: "高度不足(%.0fpt<%.0fpt)", hPt, s.minHeight) }
        if hPt > s.maxHeight { return String(format: "高度超限(%.0fpt>%.0fpt)", hPt, s.maxHeight) }
        if areaPt < s.minArea { return String(format: "面积过小(%.0f<%.0f)", areaPt, s.minArea) }
        if areaPt > s.maxArea { return String(format: "面积过大(%.0f>%.0f)", areaPt, s.maxArea) }
        if b.aspect < s.minAspect { return String(format: "过窄(%.2f<%.2f)", b.aspect, s.minAspect) }
        if b.aspect > s.maxAspect { return String(format: "过宽(%.2f>%.2f)", b.aspect, s.maxAspect) }
        if b.fillRatio < s.minFillRatio { return String(format: "不够实心(%.2f)", b.fillRatio) }
        return nil
    }

    public enum LocateError: Error {
        case invalidRule
    }

    public static func locateSecondaryPreview(
        _ sec: SecondaryRule,
        anchor: ColorBlob,
        in frame: ScreenFrame,
        pxScale: Double
    ) -> TemplateMatchResult? {
        guard sec.kind == .template, let tpl = sec.loadedTemplate else { return nil }
        let roiRect = CGRect(
            x: anchor.bbox.minX + sec.roi.fromLeft * pxScale,
            y: anchor.bbox.minY + sec.roi.fromTop * pxScale,
            width: sec.roi.width * pxScale,
            height: sec.roi.height * pxScale
        )
        return TemplateMatcher.match(
            template: tpl,
            in: frame,
            roi: roiRect,
            baseScale: pxScale / tpl.scale,
            scaleFactors: sec.scales ?? TemplateMatcher.defaultROIScales,
            allowInvert: sec.allowInvert ?? false
        )
    }

    /// 在合格候选之间排序：宽高比靠近区间中点、填充率高、面积靠近区间几何中心
    static func score(_ b: ColorBlob, _ s: ShapeRule, scale: Double) -> Double {
        let areaPt = Double(b.area) / (scale * scale)
        let aspectMid = (s.minAspect + s.maxAspect) / 2
        let aspectSpan = max(0.0001, (s.maxAspect - s.minAspect) / 2)
        let aspectScore = max(0, 1 - abs(b.aspect - aspectMid) / aspectSpan)

        let areaMid: Double
        if s.minArea > 0 && s.maxArea > 0 {
            areaMid = (s.minArea * s.maxArea).squareRoot()
        } else {
            areaMid = max(1, (s.minArea + s.maxArea) / 2)
        }
        let areaScore = max(0, 1 - abs(areaPt - areaMid) / max(areaMid, 1))

        let fillScore = min(1.0, b.fillRatio)
        return aspectScore * 0.4 + areaScore * 0.35 + fillScore * 0.25
    }

    // MARK: - 偏移推导 + 校验

    private enum DeriveOutcome {
        case success(AnchorMatch)
        case failure(RejectionStage, String)
    }

    private static func deriveAndVerify(
        _ anchor: ColorBlob,
        anchorScore: Double,
        calibratedAnchorScale: Double?,
        in frame: ScreenFrame,
        spec: AnchorSpec
    ) -> DeriveOutcome {
        // 缩放因子：默认按锚点实测逻辑高度 / 基准高度（适配页面缩放）；
        // scaleWithAnchor == false 时固定为 1.0，仅按 DPR 缩放，避免 1px 抗锯齿抖动被长偏移放大。
        let k: Double
        if spec.offset.scaleWithAnchor ?? true {
            let refHeight: Double
            if let calScale = calibratedAnchorScale,
               spec.anchorMode == .template,
               let tpl = spec.loadedAnchorTemplate {
                refHeight = Double(tpl.height) / calScale
            } else {
                refHeight = spec.offset.referenceAnchorHeight
            }
            guard refHeight > 0 else {
                return .failure(.bounds, "缩放因子无效(referenceAnchorHeight=\(spec.offset.referenceAnchorHeight))")
            }
            let anchorHeightPt = anchor.height / frame.scale
            k = anchorHeightPt / refHeight
        } else {
            k = 1.0
        }
        guard k.isFinite, k > 0 else {
            return .failure(.bounds, "缩放因子无效(referenceAnchorHeight=\(spec.offset.referenceAnchorHeight))")
        }

        // 偏移与目标尺寸都定义在逻辑点里，乘回 scale 得到像素
        let pxScale = k * frame.scale
        var cx: Double
        var cy: Double
        var targetRect: CGRect
        var secondaryScore: Double? = nil
        var calibratedSecondaryScale: Double? = nil

        if let sec = spec.secondary {
            switch locateSecondary(sec, anchor: anchor, in: frame, pxScale: pxScale) {
            case .success(let resCx, let resCy, let resRect, let resScore, let calSecScale):
                cx = resCx
                cy = resCy
                targetRect = resRect
                secondaryScore = resScore
                calibratedSecondaryScale = calSecScale
            case .failure(let reason):
                return .failure(.verifyOrSecondary, reason)
            }
        } else {
            cx = anchor.bbox.minX + spec.offset.fromLeft * pxScale
            cy = anchor.bbox.minY + spec.offset.fromTop * pxScale
            let size = max(6.0 * frame.scale, spec.offset.targetSize * pxScale)
            targetRect = CGRect(x: cx - size / 2, y: cy - size / 2, width: size, height: size)
        }

        // 必须完整落在画面内
        guard targetRect.minX >= 0, targetRect.minY >= 0,
              targetRect.maxX <= Double(frame.width), targetRect.maxY <= Double(frame.height) else {
            return .failure(.bounds, String(format: "目标越界(%.0f,%.0f %.0fx%.0f)",
                                            targetRect.minX, targetRect.minY, targetRect.width, targetRect.height))
        }

        // 二次校验（inset 为逻辑点，需按 k * scale 换算为像素，并防范内缩过度产生 CGRect.null）
        var verifyScore: Double? = nil
        if let rule = spec.verify {
            let insetPx = max(0, rule.inset * pxScale)
            let inner = targetRect.insetBy(dx: insetPx, dy: insetPx)
            guard !inner.isNull, !inner.isEmpty, inner.width >= 1, inner.height >= 1 else {
                return .failure(.verifyOrSecondary, String(format: "校验区域为空(inset=%.1fpt过大)", rule.inset))
            }
            let measured = ratio(of: rule.kind, in: frame, rect: inner, lumaCutoff: rule.lumaCutoff)
            guard measured >= rule.threshold else {
                return .failure(.verifyOrSecondary, String(format: "二次校验未通过(%@=%.2f<%.2f)",
                                                          rule.kind.rawValue, measured, rule.threshold))
            }
            verifyScore = measured
        }

        // 像素 → 全局逻辑坐标
        let point = CGPoint(x: cx / frame.scale + frame.origin.x,
                            y: cy / frame.scale + frame.origin.y)
        return .success(AnchorMatch(
            anchor: anchor,
            targetRect: targetRect,
            targetPoint: point,
            anchorScore: anchorScore,
            verifyScore: verifyScore,
            secondaryScore: secondaryScore,
            effectiveScale: pxScale,
            calibratedAnchorScale: calibratedAnchorScale,
            calibratedSecondaryScale: calibratedSecondaryScale
        ))
    }

    private enum SecondaryOutcome {
        case success(cx: Double, cy: Double, rect: CGRect, score: Double, calibratedScale: Double?)
        case failure(String)
    }

    private static func locateSecondary(_ sec: SecondaryRule, anchor: ColorBlob,
                                        in frame: ScreenFrame, pxScale: Double) -> SecondaryOutcome {
        guard sec.roi.width > 0, sec.roi.height > 0 else {
            return .failure("二次识图ROI尺寸非法(\(sec.roi.width)x\(sec.roi.height))")
        }
        let roiRect = CGRect(
            x: anchor.bbox.minX + sec.roi.fromLeft * pxScale,
            y: anchor.bbox.minY + sec.roi.fromTop * pxScale,
            width: sec.roi.width * pxScale,
            height: sec.roi.height * pxScale
        )
        let frameBounds = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
        let clipped = roiRect.intersection(frameBounds)
        guard !clipped.isNull, !clipped.isEmpty, clipped.width >= 2, clipped.height >= 2 else {
            return .failure("二次识图区域为空(ROI越界)")
        }

        switch sec.kind {
        case .template:
            guard let tpl = sec.loadedTemplate else {
                return .failure("二次识图缺少已加载的模板图")
            }
            let minScore = sec.minScore ?? 0.70
            let scales = sec.scales ?? TemplateMatcher.defaultROIScales
            let allowInvert = sec.allowInvert ?? false
            var hit = TemplateMatcher.match(
                template: tpl, in: frame, roi: clipped,
                baseScale: pxScale / tpl.scale, scaleFactors: scales, allowInvert: allowInvert
            )
            var calibratedScale: Double? = nil
            if (hit == nil || hit!.score < minScore) && scales.count > 1 {
                let altTplScale: Double = tpl.scale >= 1.5 ? 1.0 : 2.0
                if let altHit = TemplateMatcher.match(
                    template: tpl, in: frame, roi: clipped,
                    baseScale: pxScale / altTplScale, scaleFactors: scales, allowInvert: allowInvert
                ),
                   altHit.score >= minScore,
                   hit == nil || altHit.score > hit!.score + 0.05 {
                    hit = altHit
                    calibratedScale = altTplScale
                }
            }
            guard let resolvedHit = hit else {
                return .failure("二次识图未命中(template无有效匹配)")
            }
            guard resolvedHit.score >= minScore else {
                return .failure(String(format: "二次识图未命中(template=%.2f<%.2f)", resolvedHit.score, minScore))
            }
            let cx = resolvedHit.rect.midX + (sec.offsetX ?? 0) * pxScale
            let cy = resolvedHit.rect.midY + (sec.offsetY ?? 0) * pxScale
            return .success(cx: cx, cy: cy, rect: resolvedHit.rect, score: resolvedHit.score, calibratedScale: calibratedScale)

        case .blob:
            guard let color = sec.color, let shape = sec.shape else {
                return .failure("二次识图blob模式缺少color或shape规则")
            }
            guard let sub = frame.cropped(to: clipped) else {
                return .failure("二次识图区域裁剪失败")
            }
            let blobs = ColorBlobDetector.blobs(in: sub.frame, rule: shape, color: color)
            var accepted: [(blob: ColorBlob, score: Double)] = []
            for b in blobs where rejectionReason(b, shape, scale: sub.frame.scale) == nil {
                accepted.append((b, score(b, shape, scale: sub.frame.scale)))
            }
            accepted.sort { a, b in
                if a.score != b.score { return a.score > b.score }
                if a.blob.bbox.minY != b.blob.bbox.minY { return a.blob.bbox.minY < b.blob.bbox.minY }
                if a.blob.bbox.minX != b.blob.bbox.minX { return a.blob.bbox.minX < b.blob.bbox.minX }
                return a.blob.area > b.blob.area
            }
            guard let best = accepted.first else {
                return .failure("二次识图未命中(blob候选均淘汰,总数=\(blobs.count))")
            }
            let fullRect = best.blob.bbox.offsetBy(dx: Double(sub.offsetX), dy: Double(sub.offsetY))
            let cx = fullRect.midX + (sec.offsetX ?? 0) * pxScale
            let cy = fullRect.midY + (sec.offsetY ?? 0) * pxScale
            return .success(cx: cx, cy: cy, rect: fullRect, score: best.score, calibratedScale: nil)
        }
    }

    static func ratio(of kind: VerifyRule.Kind, in frame: ScreenFrame, rect: CGRect,
                      lumaCutoff: Double? = nil) -> Double {
        guard !rect.isNull, !rect.isEmpty, frame.width > 0, frame.height > 0 else { return 0 }
        let x0 = max(0, Int(rect.minX.rounded(.down)))
        let x1 = min(frame.width, Int(rect.maxX.rounded(.up)))
        let y0 = max(0, Int(rect.minY.rounded(.down)))
        let y1 = min(frame.height, Int(rect.maxY.rounded(.up)))
        guard x1 > x0, y1 > y0 else { return 0 }

        let cutoff = lumaCutoff ?? (kind == .darkRatio ? 60.0 : 190.0)
        var hit = 0, total = 0
        for y in y0..<y1 {
            for x in x0..<x1 {
                guard let (r, g, b) = frame.rgb(x: x, y: y) else { continue }
                let luma = 0.299 * Double(r) + 0.587 * Double(g) + 0.114 * Double(b)
                switch kind {
                case .darkRatio:  if luma < cutoff { hit += 1 }
                case .lightRatio: if luma > cutoff { hit += 1 }
                }
                total += 1
            }
        }
        return total > 0 ? Double(hit) / Double(total) : 0
    }
}