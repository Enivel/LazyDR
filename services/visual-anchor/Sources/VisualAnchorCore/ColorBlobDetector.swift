import Foundation

/// 同色连通块。
public struct ColorBlob {
    /// 未膨胀的紧致包围盒（像素），用于精确测量尺寸
    public let bbox: CGRect
    /// 原始像素数（未膨胀）
    public let area: Int

    public var width: Double { bbox.width }
    public var height: Double { bbox.height }
    public var aspect: Double { height > 0 ? width / height : 0 }
    public var fillRatio: Double { width > 0 && height > 0 ? Double(area) / (width * height) : 0 }
    public var center: CGPoint { CGPoint(x: bbox.midX, y: bbox.midY) }
}

/// 颜色连通域检测器。
///
/// 纯函数：只依赖像素缓冲与规则，不碰屏幕、文件、时钟。
/// 这是上一版最大的问题 —— 检测和截屏/注入混在一起，没法单独验证。
public enum ColorBlobDetector {

    public static func blobs(in frame: ScreenFrame, rule: ShapeRule, color: ColorRule) -> [ColorBlob] {
        guard frame.width > 0, frame.height > 0 else { return [] }

        // ① 颜色掩码
        let original = maskForColor(frame, color)

        // ② 膨胀仅用于「连通性」：把图标内部的同色镂空连起来。
        //    膨胀次数按 DPR 缩放（dilateIterations 单位为逻辑点），确保 @1x/@2x 桥接能力一致。
        //    注意：尺寸测量仍用未膨胀的原始像素，否则宽度会被放大、偏移换算失真。
        let iterations = rule.dilateIterations > 0
            ? max(1, Int((Double(rule.dilateIterations) * frame.scale).rounded()))
            : 0

        let connectedMask: [UInt8]
        if iterations > 0 {
            var mask = original
            var scratch = [UInt8](repeating: 0, count: mask.count)
            for _ in 0..<iterations {
                dilateSquare3x3(&mask, scratch: &scratch, width: frame.width, height: frame.height)
            }
            connectedMask = mask
        } else {
            connectedMask = original
        }

        // ③ 连通域标记
        let (labels, maxLabel) = label(connectedMask, width: frame.width, height: frame.height)

        // ④ 用原始像素统计每个连通域的紧致 bbox 与面积（按位置确定性排序）
        return components(labels: labels, maxLabel: maxLabel, original: original,
                          width: frame.width, height: frame.height)
    }

    // MARK: - 步骤实现

    static func maskForColor(_ frame: ScreenFrame, _ color: ColorRule) -> [UInt8] {
        let w = frame.width, h = frame.height
        var mask = [UInt8](repeating: 0, count: w * h)
        frame.pixels.withUnsafeBufferPointer { p in
            mask.withUnsafeMutableBufferPointer { m in
                for y in 0..<h {
                    let row = y * w
                    for x in 0..<w {
                        let i = (row + x) * 4
                        let r = Int(p[i]), g = Int(p[i + 1]), b = Int(p[i + 2])
                        if color.matches(r: r, g: g, b: b) { m[row + x] = 1 }
                    }
                }
            }
        }
        return mask
    }

    /// 3x3 方形结构元的一轮膨胀（可分离为水平 + 垂直两遍 1D 膨胀，完整覆盖画面边缘且复用缓冲）
    static func dilateSquare3x3(_ mask: inout [UInt8], scratch: inout [UInt8], width: Int, height: Int) {
        mask.withUnsafeMutableBufferPointer { src in
            scratch.withUnsafeMutableBufferPointer { tmp in
                // 水平 3 邻域 OR：src → tmp
                for y in 0..<height {
                    let row = y * width
                    if width == 1 {
                        tmp[row] = src[row]
                    } else {
                        tmp[row] = src[row] | src[row + 1]
                        if width > 2 {
                            for x in 1..<(width - 1) {
                                tmp[row + x] = src[row + x - 1] | src[row + x] | src[row + x + 1]
                            }
                        }
                        tmp[row + width - 1] = src[row + width - 2] | src[row + width - 1]
                    }
                }

                // 垂直 3 邻域 OR：tmp → src
                if height == 1 {
                    for x in 0..<width { src[x] = tmp[x] }
                } else {
                    for x in 0..<width {
                        src[x] = tmp[x] | tmp[width + x]
                    }
                    if height > 2 {
                        for y in 1..<(height - 1) {
                            let row = y * width
                            let prev = row - width
                            let next = row + width
                            for x in 0..<width {
                                src[row + x] = tmp[prev + x] | tmp[row + x] | tmp[next + x]
                            }
                        }
                    }
                    let last = (height - 1) * width
                    let prev = last - width
                    for x in 0..<width {
                        src[last + x] = tmp[prev + x] | tmp[last + x]
                    }
                }
            }
        }
    }

    /// 两遍扫描 + 并查集的 4 邻域连通域标记
    static func label(_ mask: [UInt8], width: Int, height: Int) -> (labels: [Int], maxLabel: Int) {
        var labels = [Int](repeating: 0, count: width * height)
        var parent: [Int] = [0]

        func find(_ x: Int) -> Int {
            var v = x
            while parent[v] != v { parent[v] = parent[parent[v]]; v = parent[v] }
            return v
        }
        func union(_ a: Int, _ b: Int) {
            let ra = find(a), rb = find(b)
            if ra != rb { parent[max(ra, rb)] = min(ra, rb) }
        }

        var next = 0
        mask.withUnsafeBufferPointer { m in
            labels.withUnsafeMutableBufferPointer { lbl in
                for y in 0..<height {
                    let row = y * width
                    for x in 0..<width {
                        let idx = row + x
                        guard m[idx] != 0 else { continue }
                        let left = (x > 0 && m[idx - 1] != 0) ? lbl[idx - 1] : 0
                        let up = (y > 0 && m[idx - width] != 0) ? lbl[idx - width] : 0
                        if left == 0 && up == 0 {
                            next += 1
                            parent.append(next)
                            lbl[idx] = next
                        } else if left != 0 && up != 0 {
                            lbl[idx] = min(left, up)
                            union(left, up)
                        } else {
                            lbl[idx] = left != 0 ? left : up
                        }
                    }
                }
                // 归一化根标签
                for i in 0..<lbl.count where lbl[i] != 0 {
                    lbl[i] = find(lbl[i])
                }
            }
        }
        return (labels, next)
    }

    /// 只统计「原始掩码为真」的像素 → bbox 是紧致的。
    /// 使用连续数组累加 + 坐标确定性排序，避免 Dictionary 哈希随机顺序破坏纯函数确定性。
    static func components(labels: [Int], maxLabel: Int, original: [UInt8],
                           width: Int, height: Int) -> [ColorBlob] {
        guard maxLabel > 0 else { return [] }
        struct Acc { var minX = Int.max, maxX = Int.min, minY = Int.max, maxY = Int.min, area = 0 }
        var acc = [Acc](repeating: Acc(), count: maxLabel + 1)

        original.withUnsafeBufferPointer { orig in
            labels.withUnsafeBufferPointer { lbl in
                for y in 0..<height {
                    let row = y * width
                    for x in 0..<width {
                        let idx = row + x
                        guard orig[idx] != 0 else { continue }
                        let id = lbl[idx]
                        guard id > 0 else { continue }
                        if x < acc[id].minX { acc[id].minX = x }
                        if x > acc[id].maxX { acc[id].maxX = x }
                        if y < acc[id].minY { acc[id].minY = y }
                        if y > acc[id].maxY { acc[id].maxY = y }
                        acc[id].area += 1
                    }
                }
            }
        }

        var result: [ColorBlob] = []
        result.reserveCapacity(min(maxLabel, 64))
        for id in 1...maxLabel {
            let a = acc[id]
            guard a.area > 0, a.minX != Int.max else { continue }
            let rect = CGRect(x: a.minX, y: a.minY,
                              width: a.maxX - a.minX + 1, height: a.maxY - a.minY + 1)
            result.append(ColorBlob(bbox: rect, area: a.area))
        }

        // 确定性排序：从上到下、从左到右
        result.sort { a, b in
            if a.bbox.minY != b.bbox.minY { return a.bbox.minY < b.bbox.minY }
            if a.bbox.minX != b.bbox.minX { return a.bbox.minX < b.bbox.minX }
            if a.bbox.width != b.bbox.width { return a.bbox.width < b.bbox.width }
            if a.bbox.height != b.bbox.height { return a.bbox.height < b.bbox.height }
            return a.area > b.area
        }
        return result
    }
}