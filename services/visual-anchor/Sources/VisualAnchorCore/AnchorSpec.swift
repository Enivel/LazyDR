import Foundation

public enum AnchorMode: String, Codable, Sendable {
    case color
    case template
}

/// 锚点规格：一份声明式的「在屏幕上找什么、由它推导出什么位置」。
///
/// 换一个目标 = 换一份 JSON，不改代码。所有尺寸阈值、偏移与内缩均以**逻辑点（pt）**为单位，
/// 配合 `frame.scale` 与 `referenceAnchorHeight` 归一化，因此同一份规格可同时适配 @1x / @2x / 混合 DPI。
public struct AnchorSpec: Codable, Sendable {
    public var name: String
    /// 阶段一锚点识别方式：默认 color（色块+形状）；template 支持直接用图 1 模板全屏/大区识别
    public var anchorMode: AnchorMode?
    public var anchorTemplate: String?
    public var anchorTemplateScale: Double?
    public var anchorMinScore: Double?
    public var anchorAllowInvert: Bool?

    public var color: ColorRule
    public var shape: ShapeRule
    public var offset: OffsetRule
    public var verify: VerifyRule?
    public var secondary: SecondaryRule?
    /// 规则级默认后置验收（例如图 3 成功图标）；调用 /v1/act 未传 postVerify 时自动生效
    public var postVerify: PostVerifyConfig?

    /// 运行时预加载的图 1 锚点模板（由 AnchorSpecLoader 填充，不参与 JSON 编解码）
    public var loadedAnchorTemplate: TemplateImage? = nil

    private enum CodingKeys: String, CodingKey {
        case name, anchorMode, anchorTemplate, anchorTemplateScale, anchorMinScore, anchorAllowInvert
        case color, shape, offset, verify, secondary, postVerify
    }

    public init(
        name: String,
        anchorMode: AnchorMode? = nil,
        anchorTemplate: String? = nil,
        anchorTemplateScale: Double? = nil,
        anchorMinScore: Double? = nil,
        anchorAllowInvert: Bool? = nil,
        color: ColorRule,
        shape: ShapeRule,
        offset: OffsetRule,
        verify: VerifyRule? = nil,
        secondary: SecondaryRule? = nil,
        postVerify: PostVerifyConfig? = nil,
        loadedAnchorTemplate: TemplateImage? = nil
    ) {
        self.name = name
        self.anchorMode = anchorMode
        self.anchorTemplate = anchorTemplate
        self.anchorTemplateScale = anchorTemplateScale
        self.anchorMinScore = anchorMinScore
        self.anchorAllowInvert = anchorAllowInvert
        self.color = color
        self.shape = shape
        self.offset = offset
        self.verify = verify
        self.secondary = secondary
        self.postVerify = postVerify
        self.loadedAnchorTemplate = loadedAnchorTemplate
    }
}

/// 用 RGB 区间与/或 HSV 区间筛出目标色。
///
/// 仅配置 RGB 时零额外开销；配置了任意 HSV 字段（Hue/Saturation/Value）后，
/// 对亮度/色温变化（暗屏、Night Shift、HDR/P3 漂移）显著更稳健。
public struct ColorRule: Codable, Sendable {
    public var minRed: Int
    public var maxRed: Int
    public var minGreen: Int
    public var maxGreen: Int
    public var minBlue: Int
    public var maxBlue: Int
    /// 要求 R - B 至少多大，用于排除灰/白/浅色背景干扰。
    /// 暖色（黄/橙/红）用正值；冷色（蓝/绿）应为负值或省略。
    public var minRedBlueDelta: Int?

    /// 可选 HSV 约束：Hue 单位为角度 [0, 360)，支持跨越 0° 环绕（如 minHue: 345, maxHue: 15）
    public var minHue: Double?
    public var maxHue: Double?
    public var minSaturation: Double?
    public var maxSaturation: Double?
    public var minValue: Double?
    public var maxValue: Double?

    public init(minRed: Int = 0, maxRed: Int = 255,
                minGreen: Int = 0, maxGreen: Int = 255,
                minBlue: Int = 0, maxBlue: Int = 255,
                minRedBlueDelta: Int? = nil,
                minHue: Double? = nil, maxHue: Double? = nil,
                minSaturation: Double? = nil, maxSaturation: Double? = nil,
                minValue: Double? = nil, maxValue: Double? = nil) {
        self.minRed = minRed
        self.maxRed = maxRed
        self.minGreen = minGreen
        self.maxGreen = maxGreen
        self.minBlue = minBlue
        self.maxBlue = maxBlue
        self.minRedBlueDelta = minRedBlueDelta
        self.minHue = minHue
        self.maxHue = maxHue
        self.minSaturation = minSaturation
        self.maxSaturation = maxSaturation
        self.minValue = minValue
        self.maxValue = maxValue
    }

    private enum CodingKeys: String, CodingKey {
        case minRed, maxRed, minGreen, maxGreen, minBlue, maxBlue, minRedBlueDelta
        case minHue, maxHue, minSaturation, maxSaturation, minValue, maxValue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minRed = try c.decodeIfPresent(Int.self, forKey: .minRed) ?? 0
        maxRed = try c.decodeIfPresent(Int.self, forKey: .maxRed) ?? 255
        minGreen = try c.decodeIfPresent(Int.self, forKey: .minGreen) ?? 0
        maxGreen = try c.decodeIfPresent(Int.self, forKey: .maxGreen) ?? 255
        minBlue = try c.decodeIfPresent(Int.self, forKey: .minBlue) ?? 0
        maxBlue = try c.decodeIfPresent(Int.self, forKey: .maxBlue) ?? 255
        minRedBlueDelta = try c.decodeIfPresent(Int.self, forKey: .minRedBlueDelta)
        minHue = try c.decodeIfPresent(Double.self, forKey: .minHue)
        maxHue = try c.decodeIfPresent(Double.self, forKey: .maxHue)
        minSaturation = try c.decodeIfPresent(Double.self, forKey: .minSaturation)
        maxSaturation = try c.decodeIfPresent(Double.self, forKey: .maxSaturation)
        minValue = try c.decodeIfPresent(Double.self, forKey: .minValue)
        maxValue = try c.decodeIfPresent(Double.self, forKey: .maxValue)
    }

    private var needsHSV: Bool {
        minHue != nil || maxHue != nil
            || minSaturation != nil || maxSaturation != nil
            || minValue != nil || maxValue != nil
    }

    @inline(__always)
    func matches(r: Int, g: Int, b: Int) -> Bool {
        guard r >= minRed && r <= maxRed
                && g >= minGreen && g <= maxGreen
                && b >= minBlue && b <= maxBlue else {
            return false
        }
        if let delta = minRedBlueDelta, (r - b) < delta {
            return false
        }
        guard needsHSV else { return true }

        let (h, s, v) = Self.rgbToHSV(r: r, g: g, b: b)
        if let minV = minValue, v < minV { return false }
        if let maxV = maxValue, v > maxV { return false }
        if let minS = minSaturation, s < minS { return false }
        if let maxS = maxSaturation, s > maxS { return false }

        if minHue != nil || maxHue != nil {
            guard s > 0 else { return false }
            let lo = Self.normalizeHue(minHue ?? 0)
            let hi = Self.normalizeHue(maxHue ?? 360)
            if lo <= hi {
                if h < lo || h > hi { return false }
            } else {
                // 跨越 0° 环绕（例如红色 345°..15°）
                if h < lo && h > hi { return false }
            }
        }
        return true
    }

    @inline(__always)
    private static func normalizeHue(_ deg: Double) -> Double {
        if deg >= 360 { return 360 }
        let m = deg.truncatingRemainder(dividingBy: 360)
        return m < 0 ? m + 360 : m
    }

    @inline(__always)
    private static func rgbToHSV(r: Int, g: Int, b: Int) -> (h: Double, s: Double, v: Double) {
        let rf = Double(r) / 255.0
        let gf = Double(g) / 255.0
        let bf = Double(b) / 255.0
        let cMax = max(rf, max(gf, bf))
        let cMin = min(rf, min(gf, bf))
        let delta = cMax - cMin

        let s = cMax > 0 ? (delta / cMax) : 0
        var h: Double = 0
        if delta > 1e-6 {
            if cMax == rf {
                h = 60.0 * (((gf - bf) / delta).truncatingRemainder(dividingBy: 6.0))
            } else if cMax == gf {
                h = 60.0 * (((bf - rf) / delta) + 2.0)
            } else {
                h = 60.0 * (((rf - gf) / delta) + 4.0)
            }
            if h < 0 { h += 360.0 }
        }
        return (h, s, cMax)
    }
}

/// 形状约束。用于从「一堆同色像素块」里挑出目标图标。
public struct ShapeRule: Codable, Sendable {
    public var minWidth: Double
    public var maxWidth: Double
    public var minHeight: Double
    public var maxHeight: Double
    public var minArea: Double
    public var maxArea: Double
    /// 宽/高
    public var minAspect: Double
    public var maxAspect: Double
    /// 实心程度 = 像素数 / (宽*高)
    public var minFillRatio: Double
    /// 形态学膨胀半径（逻辑点，执行时按 `frame.scale` 换算为像素步数）。
    /// 目标图标内部可能有同色镂空，膨胀可将其连成一块；设为 0 则不膨胀。
    public var dilateIterations: Int

    public init(minWidth: Double, maxWidth: Double,
                minHeight: Double, maxHeight: Double,
                minArea: Double, maxArea: Double,
                minAspect: Double, maxAspect: Double,
                minFillRatio: Double, dilateIterations: Int = 2) {
        self.minWidth = minWidth
        self.maxWidth = maxWidth
        self.minHeight = minHeight
        self.maxHeight = maxHeight
        self.minArea = minArea
        self.maxArea = maxArea
        self.minAspect = minAspect
        self.maxAspect = maxAspect
        self.minFillRatio = minFillRatio
        self.dilateIterations = dilateIterations
    }

    private enum CodingKeys: String, CodingKey {
        case minWidth, maxWidth, minHeight, maxHeight
        case minArea, maxArea, minAspect, maxAspect
        case minFillRatio, dilateIterations
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        minWidth = try c.decode(Double.self, forKey: .minWidth)
        maxWidth = try c.decode(Double.self, forKey: .maxWidth)
        minHeight = try c.decode(Double.self, forKey: .minHeight)
        maxHeight = try c.decode(Double.self, forKey: .maxHeight)
        minArea = try c.decode(Double.self, forKey: .minArea)
        maxArea = try c.decode(Double.self, forKey: .maxArea)
        minAspect = try c.decode(Double.self, forKey: .minAspect)
        maxAspect = try c.decode(Double.self, forKey: .maxAspect)
        minFillRatio = try c.decode(Double.self, forKey: .minFillRatio)
        dilateIterations = try c.decodeIfPresent(Int.self, forKey: .dilateIterations) ?? 2
    }
}

/// 锚点 → 目标的位置推导。
///
/// 设计要点（来自实测数据，不是猜的）：
///   1. 用锚点**左上角**而非中心做基准 —— 锚点右侧常粘连同色碎片（如品牌文字），
///      合并后中心会偏移，左上角稳定得多。
///   2. 缩放因子用锚点**高度**而非宽度 —— 横向合并几乎不改高度。
///
/// 实测（三张 @2x 截图，锚点高 32px = 16pt）：
///   锚点左上 → 目标中心 = (-236pt, +19pt)
/// 实测（@1x 实时截屏，锚点高 16px = 16pt）：
///   锚点左上 → 目标中心 = (-236pt, +21pt)，与逻辑点定义一致
public struct OffsetRule: Codable, Sendable {
    /// 锚点左上角 → 目标中心的 X 偏移（逻辑点，对应 referenceAnchorHeight）
    public var fromLeft: Double
    /// 同上，Y 偏移（逻辑点）
    public var fromTop: Double
    /// 基准锚点高度（逻辑点）。启用按锚点缩放时：缩放因子 k = 实测锚点逻辑高 / 该值
    public var referenceAnchorHeight: Double
    /// 目标边长（逻辑点，对应 referenceAnchorHeight）
    public var targetSize: Double
    /// 是否按锚点实测高度动态缩放偏移（默认 true，适配页面缩放；
    /// 设为 false 时 k 固定为 1.0，仅按系统 DPR 缩放，可避免 1px 抗锯齿抖动被长偏移放大）
    public var scaleWithAnchor: Bool?

    public init(fromLeft: Double, fromTop: Double,
                referenceAnchorHeight: Double, targetSize: Double,
                scaleWithAnchor: Bool? = nil) {
        self.fromLeft = fromLeft
        self.fromTop = fromTop
        self.referenceAnchorHeight = referenceAnchorHeight
        self.targetSize = targetSize
        self.scaleWithAnchor = scaleWithAnchor
    }
}

/// 命中后的二次校验，防止「颜色对但位置不对」。
public struct VerifyRule: Codable, Sendable {
    public var kind: Kind
    public var threshold: Double
    /// 校验区域相对目标框内缩多少逻辑点（执行时按 `k * frame.scale` 换算为像素）
    public var inset: Double
    /// 可选自定义明度阈值（darkRatio 默认 60，lightRatio 默认 190）
    public var lumaCutoff: Double?

    public enum Kind: String, Codable, Sendable {
        /// 区域内深色像素占比（用于确认是深色控件）
        case darkRatio
        /// 区域内浅色像素占比
        case lightRatio
    }

    public init(kind: Kind, threshold: Double, inset: Double = 0, lumaCutoff: Double? = nil) {
        self.kind = kind
        self.threshold = threshold
        self.inset = inset
        self.lumaCutoff = lumaCutoff
    }

    private enum CodingKeys: String, CodingKey {
        case kind, threshold, inset, lumaCutoff
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(Kind.self, forKey: .kind)
        threshold = try c.decode(Double.self, forKey: .threshold)
        inset = try c.decodeIfPresent(Double.self, forKey: .inset) ?? 0
        lumaCutoff = try c.decodeIfPresent(Double.self, forKey: .lumaCutoff)
    }
}

/// 锚点周边的二次识图区域（单位为逻辑点 pt，相对阶段一锚点左上角）。
public struct ROIRule: Codable, Sendable {
    public var fromLeft: Double
    public var fromTop: Double
    public var width: Double
    public var height: Double

    public init(fromLeft: Double, fromTop: Double, width: Double, height: Double) {
        self.fromLeft = fromLeft
        self.fromTop = fromTop
        self.width = width
        self.height = height
    }
}

/// 两阶段二次识图：在阶段一锚点周边扩出的 ROI 内，识别第二张图（template）或第二个色块（blob）。
public struct SecondaryRule: Codable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case template
        case blob
    }

    public var kind: Kind
    public var roi: ROIRule

    // template 模式字段
    public var template: String?
    public var templateScale: Double?
    public var minScore: Double?
    public var scales: [Double]?
    /// 是否允许反色匹配（深底亮图 ↔ 亮底深图），开启时按 |ZNCC| 评分
    public var allowInvert: Bool?

    // blob 模式字段
    public var color: ColorRule?
    public var shape: ShapeRule?

    // 命中第二目标中心后可选微调偏移（逻辑点）
    public var offsetX: Double?
    public var offsetY: Double?

    /// 运行时预加载的模板图像（由 AnchorSpecLoader 填充，不参与 JSON 编解码）
    public var loadedTemplate: TemplateImage? = nil

    private enum CodingKeys: String, CodingKey {
        case kind, roi, template, templateScale, minScore, scales, allowInvert, color, shape, offsetX, offsetY
    }

    public init(kind: Kind, roi: ROIRule,
                template: String? = nil, templateScale: Double? = nil,
                minScore: Double? = nil, scales: [Double]? = nil,
                allowInvert: Bool? = nil,
                color: ColorRule? = nil, shape: ShapeRule? = nil,
                offsetX: Double? = nil, offsetY: Double? = nil,
                loadedTemplate: TemplateImage? = nil) {
        self.kind = kind
        self.roi = roi
        self.template = template
        self.templateScale = templateScale
        self.minScore = minScore
        self.scales = scales
        self.allowInvert = allowInvert
        self.color = color
        self.shape = shape
        self.offsetX = offsetX
        self.offsetY = offsetY
        self.loadedTemplate = loadedTemplate
    }
}

public enum AnchorSpecLoader {
    public static func load(at path: String) throws -> AnchorSpec {
        let specURL = URL(fileURLWithPath: path).standardizedFileURL
        let data = try Data(contentsOf: specURL)
        var spec = try JSONDecoder().decode(AnchorSpec.self, from: data)
        let baseDir = specURL.deletingLastPathComponent()

        if let anchorPath = spec.anchorTemplate, !anchorPath.isEmpty {
            let resolved = resolveRelative(anchorPath, relativeTo: baseDir)
            spec.loadedAnchorTemplate = try TemplateImage.loadPNG(at: resolved, scale: spec.anchorTemplateScale ?? 1.0)
        }
        if var sec = spec.secondary, sec.kind == .template, let tplPath = sec.template, !tplPath.isEmpty {
            let resolved = resolveRelative(tplPath, relativeTo: baseDir)
            sec.loadedTemplate = try TemplateImage.loadPNG(at: resolved, scale: sec.templateScale ?? 1.0)
            spec.secondary = sec
        }
        if var pv = spec.postVerify {
            if pv.kind == .successTemplate, let tplPath = pv.template, !tplPath.isEmpty {
                let resolved = resolveRelative(tplPath, relativeTo: baseDir)
                pv.loadedTemplate = try TemplateImage.loadPNG(at: resolved, scale: pv.templateScale ?? 1.0)
            }
            if let dPath = pv.disappearTemplate, !dPath.isEmpty {
                let resolvedD = resolveRelative(dPath, relativeTo: baseDir)
                pv.loadedDisappearTemplate = try TemplateImage.loadPNG(at: resolvedD, scale: pv.disappearTemplateScale ?? 1.0)
            }
            spec.postVerify = pv
        }
        return spec
    }

    private static func resolveRelative(_ raw: String, relativeTo baseDir: URL) -> String {
        if raw.hasPrefix("/") { return raw }
        return URL(fileURLWithPath: raw, relativeTo: baseDir).standardizedFileURL.path
    }
}