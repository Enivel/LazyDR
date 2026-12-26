import Foundation
import CoreGraphics
import ImageIO

public struct AnchorImageAnalysis: Sendable {
    public let pixelWidth: Int
    public let pixelHeight: Int
    public let detectedScale: Double
    public let logicalWidth: Double
    public let logicalHeight: Double
    public let recommendedMode: AnchorMode
    public let dominantHue: Double?
    public let chromaticRatio: Double
    public let suggestedColor: ColorRule
    public let suggestedShape: ShapeRule
    public let summary: String
}

/// 纯函数图像分析器：根据用户截取的「图 1 锚点」自动推断 DPR、逻辑尺寸与颜色/模板模式推荐。
public enum AnchorImageAnalyzer {

    public static func detectImageScale(from data: Data, fallback: Double = 2.0) -> Double {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let dpi = props[kCGImagePropertyDPIWidth] as? Double,
              dpi > 10 else {
            return fallback
        }
        // macOS 系统截图（⌘⇧4）72 DPI = @1x，144 DPI = @2x，216 DPI = @3x
        let rawScale = dpi / 72.0
        let snapped = (rawScale * 4.0).rounded() / 4.0
        return max(1.0, min(4.0, snapped))
    }

    public static func analyze(pngData: Data, overrideScale: Double? = nil, fallbackScale: Double = 2.0) throws -> AnchorImageAnalysis {
        let tmpURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-analyze-\(UUID().uuidString).png")
        try pngData.write(to: tmpURL)
        defer { try? FileManager.default.removeItem(at: tmpURL) }

        let scale = overrideScale ?? detectImageScale(from: pngData, fallback: fallbackScale)
        let frame = try ScreenFrameLoader.loadPNG(at: tmpURL.path, scale: scale)

        let count = frame.width * frame.height
        var hueBins = [Int](repeating: 0, count: 36)
        var nonTransparentCount = 0
        var chromaticCount = 0

        frame.pixels.withUnsafeBufferPointer { p in
            for i in 0..<count {
                let b = i * 4
                let a = Int(p[b + 3])
                if a < 180 { continue }
                nonTransparentCount += 1

                var r = Int(p[b]), g = Int(p[b + 1]), bl = Int(p[b + 2])
                if a < 255 {
                    r = min(255, (r * 255) / a)
                    g = min(255, (g * 255) / a)
                    bl = min(255, (bl * 255) / a)
                }

                let (h, s, v) = rgbToHSV(r: r, g: g, b: bl)
                if s >= 0.35 && v >= 0.25 {
                    chromaticCount += 1
                    let bin = min(35, max(0, Int(h / 10.0)))
                    hueBins[bin] += 1
                }
            }
        }

        let logicalW = Double(frame.width) / scale
        let logicalH = Double(frame.height) / scale
        let areaPt = logicalW * logicalH
        let activeRatio = count > 0 ? Double(nonTransparentCount) / Double(count) : 1.0
        let chromaticRatio = nonTransparentCount > 0 ? Double(chromaticCount) / Double(nonTransparentCount) : 0.0

        var bestBin = 0
        var bestBinCount = 0
        for bin in 0..<36 where hueBins[bin] > bestBinCount {
            bestBinCount = hueBins[bin]
            bestBin = bin
        }
        // 统计主色相 ±1 桶（30° 宽）内的集中像素
        let neighborSum = hueBins[(bestBin + 35) % 36] + hueBins[bestBin] + hueBins[(bestBin + 1) % 36]
        let dominantShare = nonTransparentCount > 0 ? Double(neighborSum) / Double(nonTransparentCount) : 0.0
        let dominantHue = chromaticCount > 0 ? (Double(bestBin) * 10.0 + 5.0) : nil

        let colorRule: ColorRule
        let recommendedMode: AnchorMode
        let summary: String

        if dominantShare >= 0.22, let hue = dominantHue {
            let minH = normalizeDeg(hue - 20.0)
            let maxH = normalizeDeg(hue + 20.0)
            colorRule = ColorRule(
                minRed: 0, maxRed: 255,
                minGreen: 0, maxGreen: 255,
                minBlue: 0, maxBlue: 255,
                minHue: minH, maxHue: maxH,
                minSaturation: 0.35, minValue: 0.28
            )
            // 如果主体彩色像素够集中且占一定面积，可走极速颜色模式；但若有较多纹理或用户想通用稳妥，也可切模板
            recommendedMode = (dominantShare >= 0.35 && logicalW <= 96 && logicalH <= 96) ? .color : .template
            summary = String(
                format: "%.0f×%.0fpt (@%.2gx) · 检测到主色相 %.0f°（占比 %.0f%%），推荐使用 %@",
                logicalW, logicalH, scale, hue, dominantShare * 100,
                recommendedMode == .color ? "颜色+形状模式" : "模板匹配模式"
            )
        } else {
            colorRule = ColorRule(minRed: 0, maxRed: 255, minGreen: 0, maxGreen: 255, minBlue: 0, maxBlue: 255)
            recommendedMode = .template
            summary = String(
                format: "%.0f×%.0fpt (@%.2gx) · 检测到低饱和/黑白/多色图标（彩色占比 %.0f%%），推荐使用模板匹配模式",
                logicalW, logicalH, scale, chromaticRatio * 100
            )
        }

        let aspect = logicalH > 0 ? logicalW / logicalH : 1.0
        let shapeRule = ShapeRule(
            minWidth: max(6.0, (logicalW * 0.72).rounded(.down)),
            maxWidth: max(12.0, (logicalW * 1.45).rounded(.up)),
            minHeight: max(6.0, (logicalH * 0.72).rounded(.down)),
            maxHeight: max(12.0, (logicalH * 1.35).rounded(.up)),
            minArea: max(20.0, (areaPt * max(0.25, activeRatio * 0.55)).rounded(.down)),
            maxArea: max(60.0, (areaPt * 1.65).rounded(.up)),
            minAspect: max(0.2, aspect * 0.72),
            maxAspect: max(0.4, aspect * 1.45),
            minFillRatio: max(0.25, min(0.65, activeRatio * 0.6)),
            dilateIterations: 1
        )

        return AnchorImageAnalysis(
            pixelWidth: frame.width,
            pixelHeight: frame.height,
            detectedScale: scale,
            logicalWidth: logicalW,
            logicalHeight: logicalH,
            recommendedMode: recommendedMode,
            dominantHue: dominantHue,
            chromaticRatio: chromaticRatio,
            suggestedColor: colorRule,
            suggestedShape: shapeRule,
            summary: summary
        )
    }

    private static func normalizeDeg(_ deg: Double) -> Double {
        let m = deg.truncatingRemainder(dividingBy: 360.0)
        return m < 0 ? m + 360.0 : m
    }

    private static func rgbToHSV(r: Int, g: Int, b: Int) -> (Double, Double, Double) {
        let rf = Double(r) / 255.0
        let gf = Double(g) / 255.0
        let bf = Double(b) / 255.0
        let cMax = max(rf, max(gf, bf))
        let cMin = min(rf, min(gf, bf))
        let delta = cMax - cMin
        let s = cMax > 0 ? (delta / cMax) : 0
        var h = 0.0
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
