import Foundation
import CoreGraphics
import ImageIO

/// 一帧屏幕像素。
///
/// 这是检测层的唯一输入，与「怎么截到的」完全解耦 —— 单测时可以直接从 PNG 构造。
public struct ScreenFrame: Sendable {
    public let pixels: [UInt8]   // RGBA8，行优先，与 PNG / CGImage 同向（左上原点）
    public let width: Int
    public let height: Int
    /// 每个逻辑点对应多少像素。@1x = 1.0，@2x = 2.0。
    public let scale: Double
    /// 该显示器左上角在全局坐标中的位置（Quartz，左上原点）。
    public let origin: CGPoint

    public init(pixels: [UInt8], width: Int, height: Int, scale: Double, origin: CGPoint = .zero) {
        precondition(width >= 0 && height >= 0, "invalid frame dimensions")
        precondition(scale.isFinite && scale > 0, "scale must be finite and positive")
        precondition(pixels.count == width * height * 4, "pixel buffer size mismatch")
        self.pixels = pixels
        self.width = width
        self.height = height
        self.scale = scale
        self.origin = origin
    }

    /// 读取某像素的 RGB。越界返回 nil。
    @inline(__always)
    public func rgb(x: Int, y: Int) -> (r: Int, g: Int, b: Int)? {
        guard x >= 0, y >= 0, x < width, y < height else { return nil }
        let i = (y * width + x) * 4
        return (Int(pixels[i]), Int(pixels[i + 1]), Int(pixels[i + 2]))
    }

    /// 按像素矩形裁剪子帧（供二次识图 ROI 内复用检测器），返回裁剪后子帧及左上角像素偏移。
    public func cropped(to rect: CGRect) -> (frame: ScreenFrame, offsetX: Int, offsetY: Int)? {
        guard width > 0, height > 0, !rect.isNull, !rect.isEmpty else { return nil }
        let x0 = max(0, Int(rect.minX.rounded(.down)))
        let y0 = max(0, Int(rect.minY.rounded(.down)))
        let x1 = min(width, Int(rect.maxX.rounded(.up)))
        let y1 = min(height, Int(rect.maxY.rounded(.up)))
        let cw = x1 - x0
        let ch = y1 - y0
        guard cw > 0, ch > 0 else { return nil }

        var sub = [UInt8](repeating: 0, count: cw * ch * 4)
        pixels.withUnsafeBufferPointer { src in
            sub.withUnsafeMutableBufferPointer { dst in
                for row in 0..<ch {
                    let srcStart = ((y0 + row) * width + x0) * 4
                    let dstStart = row * cw * 4
                    dst.baseAddress!.advanced(by: dstStart)
                        .initialize(from: src.baseAddress!.advanced(by: srcStart), count: cw * 4)
                }
            }
        }
        let subOrigin = CGPoint(x: origin.x + Double(x0) / scale,
                                y: origin.y + Double(y0) / scale)
        return (ScreenFrame(pixels: sub, width: cw, height: ch, scale: scale, origin: subOrigin), x0, y0)
    }
}

/// 从 PNG 载入帧。用于离线回归测试与 fixture。
public enum ScreenFrameLoader {
    public static func loadPNG(at path: String, scale: Double, origin: CGPoint = .zero) throws -> ScreenFrame {
        guard scale.isFinite, scale > 0 else {
            throw LoaderError.invalidScale(scale)
        }
        guard let data = FileManager.default.contents(atPath: path),
              let provider = CGDataProvider(data: data as CFData),
              let source = CGImageSourceCreateWithDataProvider(provider, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            throw LoaderError.unreadable(path)
        }

        let w = image.width
        let h = image.height
        var buffer = [UInt8](repeating: 0, count: w * h * 4)
        // 统一归一化到 sRGB，避免 macOS Display P3 截图与离线 PNG 之间产生色差
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &buffer, width: w, height: h,
            bitsPerComponent: 8, bytesPerRow: w * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw LoaderError.unsupportedPixelFormat(path)
        }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ScreenFrame(pixels: buffer, width: w, height: h, scale: scale, origin: origin)
    }

    public enum LoaderError: Error, CustomStringConvertible {
        case unreadable(String)
        case unsupportedPixelFormat(String)
        case invalidScale(Double)
        public var description: String {
            switch self {
            case .unreadable(let p): return "无法读取图片: \(p)"
            case .unsupportedPixelFormat(let p): return "像素格式不受支持: \(p)"
            case .invalidScale(let s): return "非法的 scale 值: \(s)"
            }
        }
    }
}