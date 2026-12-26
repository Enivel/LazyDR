import XCTest
import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
@testable import VisualAnchorCore
@testable import VisualAnchorServer

// MARK: - 合成测试资源工具

private func encodePNG(frame: ScreenFrame, dpi: Int = 72) -> Data {
    let data = Data(frame.pixels)
    let provider = CGDataProvider(data: data as CFData)!
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    let cgImage = CGImage(
        width: frame.width,
        height: frame.height,
        bitsPerComponent: 8,
        bitsPerPixel: 32,
        bytesPerRow: frame.width * 4,
        space: cs,
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
        provider: provider,
        decode: nil,
        shouldInterpolate: false,
        intent: .defaultIntent
    )!
    let mutable = NSMutableData()
    let dest = CGImageDestinationCreateWithData(mutable, UTType.png.identifier as CFString, 1, nil)!
    let props: [CFString: Any] = [
        kCGImagePropertyDPIWidth: dpi,
        kCGImagePropertyDPIHeight: dpi,
    ]
    CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
    CGImageDestinationFinalize(dest)
    return mutable as Data
}

private func makeCanvas(width: Int, height: Int, scale: Double,
                        bg: (UInt8, UInt8, UInt8) = (242, 244, 248)) -> ScreenFrame {
    var px = [UInt8](repeating: 255, count: width * height * 4)
    for i in 0..<(width * height) {
        let base = i * 4
        px[base] = bg.0; px[base + 1] = bg.1; px[base + 2] = bg.2; px[base + 3] = 255
    }
    return ScreenFrame(pixels: px, width: width, height: height, scale: scale)
}

/// 绘制复杂多色/黑白图案（适合模板锚点、图 2、图 3）
private func drawGlyphIcon(size: Int, kind: String, bg: (UInt8, UInt8, UInt8)) -> ScreenFrame {
    var px = [UInt8](repeating: 255, count: size * size * 4)
    for y in 0..<size {
        for x in 0..<size {
            let idx = (y * size + x) * 4
            var c = bg
            let nx = Double(x) / Double(size)
            let ny = Double(y) / Double(size)

            switch kind {
            case "anchor_gear":
                // 深灰外环 + 内部白十字 + 左上蓝角标（典型复杂灰度+多色锚点）
                let dx = nx - 0.5, dy = ny - 0.5
                let r = hypot(dx, dy)
                if r >= 0.28 && r <= 0.44 {
                    c = (42, 48, 60)
                } else if abs(dx) <= 0.08 && abs(dy) <= 0.24 || abs(dy) <= 0.08 && abs(dx) <= 0.24 {
                    c = (28, 120, 230)
                }
            case "target_play":
                // 深蓝底 + 白色右指三角 + 底部白线
                if nx >= 0.08 && nx <= 0.92 && ny >= 0.08 && ny <= 0.92 {
                    c = (36, 44, 62)
                    if ny >= 0.80 && nx >= 0.22 && nx <= 0.78 {
                        c = (235, 240, 248)
                    } else if nx >= 0.34 && nx <= 0.72 {
                        let span = (0.72 - nx) * 0.72
                        if abs(ny - 0.48) <= span {
                            c = (248, 250, 255)
                        }
                    }
                }
            case "success_check":
                // 绿色圆角徽章 + 白色对勾
                let r = hypot(nx - 0.5, ny - 0.5)
                if r <= 0.44 {
                    c = (28, 168, 86)
                    // 简单 V 形对勾
                    let onLeft = nx >= 0.25 && nx <= 0.44 && abs(ny - (0.50 + (nx - 0.25) * 1.1)) <= 0.09
                    let onRight = nx >= 0.42 && nx <= 0.76 && abs(ny - (0.70 - (nx - 0.42) * 1.15)) <= 0.09
                    if onLeft || onRight {
                        c = (255, 255, 255)
                    }
                }
            case "orange_brand":
                if nx >= 0.08 && nx <= 0.92 && ny >= 0.08 && ny <= 0.92 {
                    c = (242, 128, 28)
                }
            default:
                break
            }
            px[idx] = c.0; px[idx + 1] = c.1; px[idx + 2] = c.2; px[idx + 3] = 255
        }
    }
    return ScreenFrame(pixels: px, width: size, height: size, scale: 1.0)
}

private func paste(icon: ScreenFrame, onto canvas: ScreenFrame, atX x0: Int, atY y0: Int) -> ScreenFrame {
    var px = canvas.pixels
    for y in 0..<icon.height {
        let dy = y0 + y
        guard dy >= 0, dy < canvas.height else { continue }
        for x in 0..<icon.width {
            let dx = x0 + x
            guard dx >= 0, dx < canvas.width else { continue }
            let srcIdx = (y * icon.width + x) * 4
            let dstIdx = (dy * canvas.width + dx) * 4
            px[dstIdx] = icon.pixels[srcIdx]
            px[dstIdx + 1] = icon.pixels[srcIdx + 1]
            px[dstIdx + 2] = icon.pixels[srcIdx + 2]
            px[dstIdx + 3] = 255
        }
    }
    return ScreenFrame(pixels: px, width: canvas.width, height: canvas.height, scale: canvas.scale, origin: canvas.origin)
}

private final class PipelineMockScreen: ScreenProvider, @unchecked Sendable {
    private let lock = NSLock()
    var snapshot: DisplaySnapshot

    init(snapshot: DisplaySnapshot) {
        self.snapshot = snapshot
    }

    func hasScreenCapturePermission() -> Bool { true }
    func isScreenLocked() -> Bool { false }
    func captureAllDisplays() async throws -> [DisplaySnapshot] {
        lock.withLock { [snapshot] }
    }

    func update(_ newFrame: ScreenFrame) {
        lock.withLock {
            snapshot = DisplaySnapshot(displayID: snapshot.displayID, frame: newFrame)
        }
    }
}

private final class PipelineMockInput: InputInjector, @unchecked Sendable {
    private let lock = NSLock()
    var onClick: (@Sendable (CGPoint) -> Void)?
    private(set) var clicks: [CGPoint] = []

    func hasAccessibilityPermission() -> Bool { true }
    func click(at point: CGPoint, clickCount: Int, holdMs: Int, restoreCursor: Bool) async throws {
        let cb = lock.withLock { () -> (@Sendable (CGPoint) -> Void)? in
            clicks.append(point)
            return onClick
        }
        cb?(point)
    }
}

// MARK: - 测试用例

final class ThreeImagePipelineTests: XCTestCase {

    func testAnchorImageAnalyzerDetectsDPIAndRecommendsMode() throws {
        let orangePNG = encodePNG(frame: drawGlyphIcon(size: 56, kind: "orange_brand", bg: (255, 255, 255)), dpi: 144)
        let orangeAnalysis = try AnchorImageAnalyzer.analyze(pngData: orangePNG)
        XCTAssertEqual(orangeAnalysis.detectedScale, 2.0, accuracy: 0.01)
        XCTAssertEqual(orangeAnalysis.logicalWidth, 28.0, accuracy: 0.1)
        XCTAssertEqual(orangeAnalysis.recommendedMode, .color)

        let gearPNG = encodePNG(frame: drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248)), dpi: 72)
        let gearAnalysis = try AnchorImageAnalyzer.analyze(pngData: gearPNG)
        XCTAssertEqual(gearAnalysis.detectedScale, 1.0, accuracy: 0.01)
        XCTAssertEqual(gearAnalysis.recommendedMode, .template)
    }

    func testThreeImageRuleSaveReloadAndEndToEndHTTPAct() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-3img-specs-\(UUID().uuidString)", isDirectory: true)
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-3img-fail-\(UUID().uuidString)", isDirectory: true)
        AppLogger.shared.configure(logFileURL: failDir.appendingPathComponent("test.log"))
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        // 1. 生成图 1（复杂灰蓝齿轮锚点 @1x 28x28）、图 2（目标播放按钮 @1x 28x28）、图 3（成功绿勾 @1x 28x28）
        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))

        let anchorPNG = encodePNG(frame: anchorIcon, dpi: 72)
        let targetPNG = encodePNG(frame: targetIcon, dpi: 72)
        let successPNG = encodePNG(frame: successIcon, dpi: 72)

        // 2. 通过 SpecRegistry.saveRule 持久化三图规则（模拟界面点击「保存并生效」）
        let registry = SpecRegistry(specsDir: specsDir)
        let roi = ROIRule(fromLeft: 120, fromTop: -20, width: 170, height: 70)
        let specToSave = AnchorSpec(
            name: "three-image-deploy",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(
                minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48,
                minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5,
                minFillRatio: 0.4, dilateIterations: 1
            ),
            offset: OffsetRule(fromLeft: 205, fromTop: 15, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(
                kind: .template,
                roi: roi,
                templateScale: 1.0,
                minScore: 0.75,
                scales: [0.9, 1.0, 1.1],
                allowInvert: false
            ),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 40,
                timeoutMs: 800,
                intervalMs: 40,
                templateScale: 1.0,
                minScore: 0.80,
                allowInvert: false
            )
        )

        let reloadRes = try registry.saveRule(
            slug: "three-image-deploy",
            spec: specToSave,
            anchorPNG: anchorPNG,
            targetPNG: targetPNG,
            successPNG: successPNG
        )
        XCTAssertEqual(reloadRes.loaded.count, 1)
        XCTAssertTrue(reloadRes.loaded[0].hasPostVerify)
        XCTAssertEqual(reloadRes.loaded[0].anchorMode, .template)

        // 3. 构造 @2x（1280x800）测试桌面画面：
        //    - 顶栏放一个与图 1 完全一样的干扰锚点 (60, 20)，但右侧没有图 2
        //    - 主卡片放真实图 1 @ (180, 280)，并在 ROI 内相对偏移 (+160pt, 0pt) 放图 2（实际像素在 180 + 320 = 500）
        let anchor2x = drawGlyphIcon(size: 56, kind: "anchor_gear", bg: (242, 244, 248))
        let target2x = drawGlyphIcon(size: 56, kind: "target_play", bg: (242, 244, 248))
        let success2x = drawGlyphIcon(size: 56, kind: "success_check", bg: (242, 244, 248))

        var beforeFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        beforeFrame = paste(icon: anchor2x, onto: beforeFrame, atX: 60, atY: 20)
        beforeFrame = paste(icon: anchor2x, onto: beforeFrame, atX: 180, atY: 280)
        beforeFrame = paste(icon: target2x, onto: beforeFrame, atX: 500, atY: 280)

        // 点击后，在目标位置旁出现图 3 成功图标 (500, 280)
        var afterFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        afterFrame = paste(icon: anchor2x, onto: afterFrame, atX: 180, atY: 280)
        afterFrame = paste(icon: success2x, onto: afterFrame, atX: 500, atY: 280)

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let nextFrame = afterFrame
        input.onClick = { _ in
            screen.update(nextFrame)
        }

        let engine = ActionEngine(screen: screen, input: input)
        let server = HTTPServer(
            host: "127.0.0.1",
            port: 0,
            authToken: nil,
            engine: engine,
            registry: registry,
            screen: screen,
            input: input,
            failureRecorder: FailureRecorder(rootDir: failDir)
        )
        let port = try await server.start()
        defer { server.stop() }

        // 4. 调用方仅传 {"spec": "three-image-deploy"}，验证自动完成 图1→ROI找图2→点击→图3验收
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/act")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{\"spec\":\"three-image-deploy\",\"stableFrames\":1}".utf8)

        let (data, resp) = try await URLSession.shared.data(for: req)
        XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)

        let result = try JSONDecoder().decode(ActionResponse.self, from: data)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.status, .succeeded)
        XCTAssertGreaterThanOrEqual(result.match?.secondaryScore ?? 0, 0.75)
        XCTAssertGreaterThanOrEqual(result.postVerifyScore ?? 0, 0.80)

        // 目标图 2 在 @2x 下左上角 (500, 280) 尺寸 56x56 → 像素中心 (528, 308) → 逻辑点 (264, 154)
        XCTAssertEqual(input.clicks.count, 1)
        XCTAssertEqual(input.clicks[0].x, 264.0, accuracy: 2.5)
        XCTAssertEqual(input.clicks[0].y, 154.0, accuracy: 2.5)
    }

    func testLargeRetinaTemplateFullScreenSearchStaysFast() throws {
        // 构造 2560x1600 @2x 大屏 + 120x80 大矩形模板（模拟直接截取较大 UI 块），验证毫秒级命中不卡顿
        let tw = 120, th = 80
        var tplPx = [UInt8](repeating: 255, count: tw * th * 4)
        for y in 0..<th {
            for x in 0..<tw {
                let idx = (y * tw + x) * 4
                var c: (UInt8, UInt8, UInt8) = (242, 244, 248)
                if x >= 8 && x <= tw - 8 && y >= 8 && y <= th - 8 {
                    c = (36, 46, 66)
                    if x >= 18 && x <= 48 && y >= 22 && y <= 58 {
                        c = (242, 128, 28)
                    } else if x >= 60 && x <= 102 && y >= 32 && y <= 46 {
                        c = (240, 244, 250)
                    }
                }
                tplPx[idx] = c.0; tplPx[idx + 1] = c.1; tplPx[idx + 2] = c.2; tplPx[idx + 3] = 255
            }
        }
        let tplFrame = ScreenFrame(pixels: tplPx, width: tw, height: th, scale: 2.0)
        var tplLuma = [Float](repeating: 0, count: tw * th)
        for i in 0..<(tw * th) {
            let b = i * 4
            tplLuma[i] = 0.299 * Float(tplPx[b]) + 0.587 * Float(tplPx[b + 1]) + 0.114 * Float(tplPx[b + 2])
        }
        let tpl = TemplateImage(luma: tplLuma, width: tw, height: th, scale: 2.0)

        var screen = makeCanvas(width: 2560, height: 1600, scale: 2.0)
        screen = paste(icon: tplFrame, onto: screen, atX: 1100, atY: 720)

        let started = ContinuousClock.now
        let hits = TemplateMatcher.matchCandidates(
            template: tpl,
            in: screen,
            roi: CGRect(x: 0, y: 0, width: screen.width, height: screen.height),
            baseScale: 1.0,
            minScore: 0.80,
            scaleFactors: [0.9, 1.0, 1.1],
            maxCandidates: 4
        )
        let elapsed = ContinuousClock.now - started
        let ms = Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15

        XCTAssertEqual(hits.count, 1)
        XCTAssertGreaterThanOrEqual(hits[0].score, 0.85)
        XCTAssertEqual(hits[0].rect.minX, 1100.0, accuracy: 4.0)
        XCTAssertEqual(hits[0].rect.minY, 720.0, accuracy: 4.0)
#if DEBUG
        let budgetMs = 2000.0
#else
        let budgetMs = 300.0
#endif
        XCTAssertLessThan(ms, budgetMs, "全屏大模板匹配应保持在 \(budgetMs)ms 以内，实际 \(ms)ms")
    }

    func testAppLoggerWritesToFileAndRingBuffer() throws {
        let logURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-log-\(UUID().uuidString)/app.log")
        defer { try? FileManager.default.removeItem(at: logURL.deletingLastPathComponent()) }

        let logger = AppLogger(logFileURL: logURL)
        logger.log("INFO", "测试日志第一条")
        logger.log("WARN", "测试日志第二条")

        XCTAssertEqual(logger.recentLines().count, 2)
        let content = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertTrue(content.contains("测试日志第一条"))
        XCTAssertTrue(content.contains("测试日志第二条"))
    }

    func testColorAwareTemplateMatcherRejectsGrayAndWrongHueDecoys() throws {
        // 构造鲜红品牌图标模板（深背景 + 亮红图形）
        func makeColoredBadge(fg: (UInt8, UInt8, UInt8), bg: (UInt8, UInt8, UInt8) = (32, 34, 40)) -> ScreenFrame {
            let sz = 32
            var px = [UInt8](repeating: 255, count: sz * sz * 4)
            for y in 0..<sz {
                for x in 0..<sz {
                    let idx = (y * sz + x) * 4
                    let nx = Double(x) / Double(sz), ny = Double(y) / Double(sz)
                    let isGlyph = nx >= 0.22 && nx <= 0.78 && ny >= 0.22 && ny <= 0.78 && (nx <= 0.45 || ny >= 0.55 || hypot(nx - 0.58, ny - 0.42) <= 0.20)
                    let c = isGlyph ? fg : bg
                    px[idx] = c.0; px[idx + 1] = c.1; px[idx + 2] = c.2; px[idx + 3] = 255
                }
            }
            return ScreenFrame(pixels: px, width: sz, height: sz, scale: 1.0)
        }

        let redIcon = makeColoredBadge(fg: (220, 48, 56))
        // 同形状同亮度但纯灰、以及同形状青蓝色干扰图
        // Y(220, 48, 56) ≈ 0.299*220 + 0.587*48 + 0.114*56 ≈ 100
        let grayDecoy = makeColoredBadge(fg: (100, 100, 100))
        let blueDecoy = makeColoredBadge(fg: (36, 112, 224))

        let tmpPNG = FileManager.default.temporaryDirectory.appendingPathComponent("va-red-\(UUID().uuidString).png")
        try encodePNG(frame: redIcon, dpi: 72).write(to: tmpPNG)
        defer { try? FileManager.default.removeItem(at: tmpPNG) }
        let redTpl = try TemplateImage.loadPNG(at: tmpPNG.path, scale: 1.0)

        var redCanvas = makeCanvas(width: 160, height: 120, scale: 1.0, bg: (32, 34, 40))
        redCanvas = paste(icon: redIcon, onto: redCanvas, atX: 60, atY: 40)
        let redHit = TemplateMatcher.match(
            template: redTpl, in: redCanvas,
            roi: CGRect(x: 0, y: 0, width: 160, height: 120),
            baseScale: 1.0, scaleFactors: [1.0], allowInvert: true
        )
        XCTAssertNotNil(redHit)
        XCTAssertGreaterThan(redHit?.score ?? 0, 0.85)

        var grayCanvas = makeCanvas(width: 160, height: 120, scale: 1.0, bg: (32, 34, 40))
        grayCanvas = paste(icon: grayDecoy, onto: grayCanvas, atX: 60, atY: 40)
        let grayHit = TemplateMatcher.match(
            template: redTpl, in: grayCanvas,
            roi: CGRect(x: 0, y: 0, width: 160, height: 120),
            baseScale: 1.0, scaleFactors: [1.0], allowInvert: true
        )
        XCTAssertLessThanOrEqual(grayHit?.score ?? 0, 0.45)

        var blueCanvas = makeCanvas(width: 160, height: 120, scale: 1.0, bg: (32, 34, 40))
        blueCanvas = paste(icon: blueDecoy, onto: blueCanvas, atX: 60, atY: 40)
        let blueHit = TemplateMatcher.match(
            template: redTpl, in: blueCanvas,
            roi: CGRect(x: 0, y: 0, width: 160, height: 120),
            baseScale: 1.0, scaleFactors: [1.0], allowInvert: true
        )
        XCTAssertLessThanOrEqual(blueHit?.score ?? 0, 0.45)
    }

    func testMultiDisplayLocatePicksHighestScoringDisplay() async throws {
        final class MultiDisplayMockScreen: ScreenProvider, @unchecked Sendable {
            let snapshots: [DisplaySnapshot]
            init(snapshots: [DisplaySnapshot]) { self.snapshots = snapshots }
            func hasScreenCapturePermission() -> Bool { true }
            func isScreenLocked() -> Bool { false }
            func captureAllDisplays() async throws -> [DisplaySnapshot] { snapshots }
        }

        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))

        // 制作一个部分遮挡的低分干扰目标（顶部/右侧擦除几行，保证仍超过阈值 0.65 但低于完美模板）
        var degradedPx = targetIcon.pixels
        for y in 0..<6 {
            for x in 0..<28 {
                let idx = (y * 28 + x) * 4
                degradedPx[idx] = 180; degradedPx[idx + 1] = 185; degradedPx[idx + 2] = 195
            }
        }
        let degradedTarget = ScreenFrame(pixels: degradedPx, width: 28, height: 28, scale: 1.0)

        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("va-multi-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let anchorURL = tmpDir.appendingPathComponent("anchor.png")
        let targetURL = tmpDir.appendingPathComponent("target.png")
        try encodePNG(frame: anchorIcon, dpi: 72).write(to: anchorURL)
        try encodePNG(frame: targetIcon, dpi: 72).write(to: targetURL)
        let anchorTpl = try TemplateImage.loadPNG(at: anchorURL.path, scale: 1.0)
        let targetTpl = try TemplateImage.loadPNG(at: targetURL.path, scale: 1.0)

        var frame1 = makeCanvas(width: 400, height: 200, scale: 1.0)
        frame1 = paste(icon: anchorIcon, onto: frame1, atX: 40, atY: 60)
        frame1 = paste(icon: degradedTarget, onto: frame1, atX: 180, atY: 60)

        var frame2 = makeCanvas(width: 400, height: 200, scale: 1.0)
        frame2 = paste(icon: anchorIcon, onto: frame2, atX: 40, atY: 60)
        frame2 = paste(icon: targetIcon, onto: frame2, atX: 180, atY: 60)
        frame2 = ScreenFrame(pixels: frame2.pixels, width: frame2.width, height: frame2.height, scale: frame2.scale, origin: CGPoint(x: 1000, y: 0))

        let spec = AnchorSpec(
            name: "multi-display-best",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.70,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 154, fromTop: 14, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(
                kind: .template,
                roi: ROIRule(fromLeft: 100, fromTop: -20, width: 120, height: 80),
                templateScale: 1.0,
                minScore: 0.60,
                scales: [1.0],
                allowInvert: false,
                loadedTemplate: targetTpl
            ),
            loadedAnchorTemplate: anchorTpl
        )

        let screen1Only = MultiDisplayMockScreen(snapshots: [
            DisplaySnapshot(displayID: 1, frame: frame1),
        ])
        let res1 = await ActionEngine(screen: screen1Only, input: PipelineMockInput())
            .locate(request: LocateRequest(spec: spec.name, stableFrames: 1), spec: spec, requestId: "test-disp1")
        XCTAssertTrue(res1.ok)

        let screen = MultiDisplayMockScreen(snapshots: [
            DisplaySnapshot(displayID: 1, frame: frame1),
            DisplaySnapshot(displayID: 2, frame: frame2),
        ])
        let engine = ActionEngine(screen: screen, input: PipelineMockInput())
        let res = await engine.locate(request: LocateRequest(spec: spec.name, stableFrames: 1), spec: spec, requestId: "test-multi")

        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.match?.displayId, 2)
        XCTAssertGreaterThan(res.match?.secondaryScore ?? 0, (res1.match?.secondaryScore ?? 0) + 0.05)
        XCTAssertGreaterThan(res.match?.secondaryScore ?? 0, 0.85)
        XCTAssertEqual(res.match?.targetPoint.x ?? 0, 1194.0, accuracy: 2.0)
    }

    func testCustomPostVerifyROIRoundTripsAndAcceptsDifferentRegionFromStep2() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-pv-roi-\(UUID().uuidString)", isDirectory: true)
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-pv-roi-fail-\(UUID().uuidString)", isDirectory: true)
        AppLogger.shared.configure(logFileURL: failDir.appendingPathComponent("test.log"))
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))

        let anchorPNG = encodePNG(frame: anchorIcon, dpi: 72)
        let targetPNG = encodePNG(frame: targetIcon, dpi: 72)
        let successPNG = encodePNG(frame: successIcon, dpi: 72)

        // 图 2 在锚点右侧 (160pt)，但图 3 位于锚点上方远端 (-150pt 处，超出点击周围 200x120pt，也不在图 2 ROI 内)
        let step2ROI = ROIRule(fromLeft: 120, fromTop: -20, width: 170, height: 70)
        let step3ROI = ROIRule(fromLeft: 20, fromTop: -180, width: 120, height: 80)

        let registry = SpecRegistry(specsDir: specsDir)
        let specToSave = AnchorSpec(
            name: "custom-step3-roi",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 205, fromTop: 15, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(kind: .template, roi: step2ROI, templateScale: 1.0, minScore: 0.75, scales: [1.0], allowInvert: false),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 20,
                timeoutMs: 400,
                intervalMs: 40,
                templateScale: 1.0,
                minScore: 0.80,
                allowInvert: false,
                roi: step3ROI
            )
        )

        let reloadRes = try registry.saveRule(slug: "custom-step3-roi", spec: specToSave, anchorPNG: anchorPNG, targetPNG: targetPNG, successPNG: successPNG)
        XCTAssertEqual(reloadRes.loaded.count, 1)
        let reloaded = try XCTUnwrap(registry.spec(named: "custom-step3-roi"))
        let savedPVROI = try XCTUnwrap(reloaded.postVerify?.roi)
        XCTAssertEqual(savedPVROI.fromLeft, 20, accuracy: 0.1)
        XCTAssertEqual(savedPVROI.fromTop, -180, accuracy: 0.1)
        XCTAssertEqual(savedPVROI.width, 120, accuracy: 0.1)
        XCTAssertEqual(savedPVROI.height, 80, accuracy: 0.1)

        // 构造 @2x 画面：锚点在 (180, 460)，图 2 在 (500, 460)，点击后图 3 出现在锚点上方 (260, 140) -> 相对锚点 (+40pt, -160pt)
        let anchor2x = drawGlyphIcon(size: 56, kind: "anchor_gear", bg: (242, 244, 248))
        let target2x = drawGlyphIcon(size: 56, kind: "target_play", bg: (242, 244, 248))
        let success2x = drawGlyphIcon(size: 56, kind: "success_check", bg: (242, 244, 248))

        var beforeFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        beforeFrame = paste(icon: anchor2x, onto: beforeFrame, atX: 180, atY: 460)
        beforeFrame = paste(icon: target2x, onto: beforeFrame, atX: 500, atY: 460)

        var afterFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        afterFrame = paste(icon: anchor2x, onto: afterFrame, atX: 180, atY: 460)
        afterFrame = paste(icon: success2x, onto: afterFrame, atX: 260, atY: 140)

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let nextFrame = afterFrame
        input.onClick = { _ in screen.update(nextFrame) }

        let engine = ActionEngine(screen: screen, input: input)
        let res = await engine.act(
            request: ActRequest(spec: reloaded.name, stableFrames: 1, maxActRetries: 0),
            spec: reloaded,
            requestId: "test-custom-pv-roi",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) }
        )

        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.status, .succeeded)
        XCTAssertGreaterThanOrEqual(res.postVerifyScore ?? 0, 0.80)
    }

    func testSmallDarkModeColoredTemplateFoundAcrossLargeScreen() throws {
        // 模拟深色 2560x1080 @1x 桌面：满屏 30 个高亮白字/灰块干扰项，目标仅为一个 28x27px 暗灰底细红 'W' 锚点
        let tw = 28, th = 27
        var tplPx = [UInt8](repeating: 255, count: tw * th * 4)
        for y in 0..<th {
            for x in 0..<tw {
                let idx = (y * tw + x) * 4
                var c: (UInt8, UInt8, UInt8) = (44, 46, 52)
                // 绘制 2px 细红 'W' 字形（模拟 WPS 小红标）
                let onLeftStroke = (y >= 7 && y <= 20) && abs(Double(x) - (7.0 + Double(y - 7) * 0.25)) <= 1.1
                let onMidLeft = (y >= 11 && y <= 20) && abs(Double(x) - (13.5 - Double(y - 11) * 0.35)) <= 1.1
                let onMidRight = (y >= 11 && y <= 20) && abs(Double(x) - (14.5 + Double(y - 11) * 0.35)) <= 1.1
                let onRightStroke = (y >= 7 && y <= 20) && abs(Double(x) - (21.0 - Double(y - 7) * 0.25)) <= 1.1
                if onLeftStroke || onMidLeft || onMidRight || onRightStroke {
                    c = (224, 48, 36)
                }
                tplPx[idx] = c.0; tplPx[idx + 1] = c.1; tplPx[idx + 2] = c.2; tplPx[idx + 3] = 255
            }
        }
        let tplFrame = ScreenFrame(pixels: tplPx, width: tw, height: th, scale: 1.0)
        let tmpPNG = FileManager.default.temporaryDirectory.appendingPathComponent("va-wps-\(UUID().uuidString).png")
        try encodePNG(frame: tplFrame, dpi: 72).write(to: tmpPNG)
        defer { try? FileManager.default.removeItem(at: tmpPNG) }
        let redWTpl = try TemplateImage.loadPNG(at: tmpPNG.path, scale: 1.0)

        var screen = makeCanvas(width: 2560, height: 1080, scale: 1.0, bg: (30, 32, 38))
        // 在暗屏各处铺 30 个与 'W' 对比度极高的白色图形干扰块
        let whiteDecoy = drawGlyphIcon(size: 28, kind: "target_play", bg: (30, 32, 38))
        for i in 0..<30 {
            let dx = 80 + (i % 10) * 230
            let dy = 80 + (i / 10) * 260
            screen = paste(icon: whiteDecoy, onto: screen, atX: dx, atY: dy)
        }
        // 把真正的 28x27 红 W 放在中间偏下
        screen = paste(icon: tplFrame, onto: screen, atX: 1180, atY: 640)

        let hits = TemplateMatcher.matchCandidates(
            template: redWTpl,
            in: screen,
            roi: CGRect(x: 0, y: 0, width: screen.width, height: screen.height),
            baseScale: 1.0,
            minScore: 0.64,
            scaleFactors: [0.9, 1.0, 1.1],
            allowInvert: false,
            maxCandidates: 8
        )

        XCTAssertFalse(hits.isEmpty, "应在大屏 30 个高亮干扰块中找到 28x27px 红标")
        XCTAssertGreaterThanOrEqual(hits.first?.score ?? 0, 0.85)
        XCTAssertEqual(hits.first?.rect.minX ?? -1, 1180.0, accuracy: 2.0)
        XCTAssertEqual(hits.first?.rect.minY ?? -1, 640.0, accuracy: 2.0)
    }

    func testPartialGraphicCropMatchesAcrossWideScalesAndBackgroundShifts() throws {
        // 构造「局部裁切图形」（仅截取图标/界面一角：一半亮红弧形 + 延伸边线，紧贴边缘、无完整留白外框）
        func renderPartialGraphic(
            width w: Int,
            height h: Int,
            fg: (UInt8, UInt8, UInt8),
            bg: (UInt8, UInt8, UInt8),
            border: (UInt8, UInt8, UInt8)
        ) -> ScreenFrame {
            var px = [UInt8](repeating: 255, count: w * h * 4)
            for y in 0..<h {
                for x in 0..<w {
                    let idx = (y * w + x) * 4
                    let nx = Double(x) / Double(w)
                    let ny = Double(y) / Double(h)
                    var c = bg
                    // 截断到边界的 L 形UI分界线
                    if abs(ny - 0.14) <= 0.05 || (nx >= 0.86 && ny >= 0.12) {
                        c = border
                    }
                    // 半个被裁切的彩色折线/圆弧主体（左侧直接截断在边缘 nx = 0）
                    let distLeftArc = hypot(nx - 0.10, ny - 0.56)
                    let inBand = distLeftArc >= 0.16 && distLeftArc <= 0.36 && nx <= 0.56
                    let inWing = ny >= 0.38 && ny <= 0.72 && abs(nx - 0.56 - (0.56 - ny) * 0.45) <= 0.12
                    if inBand || inWing {
                        c = fg
                    }
                    px[idx] = c.0; px[idx + 1] = c.1; px[idx + 2] = c.2; px[idx + 3] = 255
                }
            }
            return ScreenFrame(pixels: px, width: w, height: h, scale: 1.0)
        }

        let tplFrame = renderPartialGraphic(
            width: 34, height: 28,
            fg: (224, 58, 48),
            bg: (36, 38, 44),
            border: (132, 138, 150)
        )
        let tmpPNG = FileManager.default.temporaryDirectory.appendingPathComponent("va-partial-\(UUID().uuidString).png")
        try encodePNG(frame: tplFrame, dpi: 72).write(to: tmpPNG)
        defer { try? FileManager.default.removeItem(at: tmpPNG) }
        let tpl = try TemplateImage.loadPNG(at: tmpPNG.path, scale: 1.0)

        // 1. 0.76x 缩小 + 全屏搜索（旧版 [0.9, 1.0, 1.1] 完全无法覆盖）
        let smallIcon = renderPartialGraphic(
            width: Int((34.0 * 0.76).rounded()),
            height: Int((28.0 * 0.76).rounded()),
            fg: (224, 58, 48),
            bg: (36, 38, 44),
            border: (132, 138, 150)
        )
        var smallScreen = makeCanvas(width: 960, height: 600, scale: 1.0, bg: (36, 38, 44))
        smallScreen = paste(icon: smallIcon, onto: smallScreen, atX: 410, atY: 260)
        let smallHits = TemplateMatcher.matchCandidates(
            template: tpl, in: smallScreen,
            roi: CGRect(x: 0, y: 0, width: smallScreen.width, height: smallScreen.height),
            baseScale: 1.0, minScore: 0.70, allowInvert: false
        )
        XCTAssertFalse(smallHits.isEmpty, "0.76x 缩放下的局部截块应能在全屏命中")
        XCTAssertGreaterThanOrEqual(smallHits.first?.score ?? 0, 0.75)
        XCTAssertEqual(smallHits.first?.rect.midX ?? 0, 410.0 + Double(smallIcon.width) * 0.5, accuracy: 4.0)

        // 2. 1.32x 放大 + 悬停高亮背景 (78, 90, 112)
        let largeHoverIcon = renderPartialGraphic(
            width: Int((34.0 * 1.32).rounded()),
            height: Int((28.0 * 1.32).rounded()),
            fg: (230, 68, 54),
            bg: (78, 90, 112),
            border: (165, 178, 196)
        )
        var largeScreen = makeCanvas(width: 960, height: 600, scale: 1.0, bg: (42, 46, 56))
        largeScreen = paste(icon: largeHoverIcon, onto: largeScreen, atX: 320, atY: 190)
        let largeHit = TemplateMatcher.match(
            template: tpl, in: largeScreen,
            roi: CGRect(x: 220, y: 120, width: 280, height: 200),
            baseScale: 1.0, allowInvert: false
        )
        XCTAssertGreaterThanOrEqual(largeHit?.score ?? 0, 0.72, "1.32x 放大 + 悬停背景变化应稳定命中")

        // 3. 深色底切换到亮白底 (240, 242, 246)，即使 allowInvert == false 也应被彩色梯度极性兜底命中
        let lightIcon = renderPartialGraphic(
            width: 34, height: 28,
            fg: (220, 52, 44),
            bg: (240, 242, 246),
            border: (95, 102, 116)
        )
        var lightScreen = makeCanvas(width: 960, height: 600, scale: 1.0, bg: (240, 242, 246))
        lightScreen = paste(icon: lightIcon, onto: lightScreen, atX: 520, atY: 240)
        let lightHits = TemplateMatcher.matchCandidates(
            template: tpl, in: lightScreen,
            roi: CGRect(x: 0, y: 0, width: lightScreen.width, height: lightScreen.height),
            baseScale: 1.0, minScore: 0.68, allowInvert: false
        )
        XCTAssertFalse(lightHits.isEmpty, "深色切换白底主题后同色相局部图形应能全屏识别")
        XCTAssertGreaterThanOrEqual(lightHits.first?.score ?? 0, 0.72)

        // 4. 强夜览护眼暖色 + 暗屏 -30% 亮度 + 轻微色偏
        let nightDimIcon = renderPartialGraphic(
            width: 34, height: 28,
            fg: (176, 58, 30),
            bg: (30, 26, 22),
            border: (108, 98, 82)
        )
        var nightScreen = makeCanvas(width: 300, height: 200, scale: 1.0, bg: (30, 26, 22))
        nightScreen = paste(icon: nightDimIcon, onto: nightScreen, atX: 110, atY: 80)
        let nightHit = TemplateMatcher.match(
            template: tpl, in: nightScreen,
            roi: CGRect(x: 0, y: 0, width: 300, height: 200),
            baseScale: 1.0, allowInvert: false
        )
        XCTAssertGreaterThanOrEqual(nightHit?.score ?? 0, 0.72, "暗屏 + 暖色偏移下应稳定命中")

        // 5. 同形状纯灰与异色蓝色干扰项必须继续被拦截
        let grayDecoy = renderPartialGraphic(width: 34, height: 28, fg: (110, 110, 110), bg: (36, 38, 44), border: (132, 138, 150))
        let blueDecoy = renderPartialGraphic(width: 34, height: 28, fg: (36, 128, 228), bg: (36, 38, 44), border: (132, 138, 150))

        var grayCanvas = makeCanvas(width: 240, height: 180, scale: 1.0, bg: (36, 38, 44))
        grayCanvas = paste(icon: grayDecoy, onto: grayCanvas, atX: 80, atY: 60)
        let grayHit = TemplateMatcher.match(template: tpl, in: grayCanvas, roi: CGRect(x: 0, y: 0, width: 240, height: 180), baseScale: 1.0, allowInvert: false)
        XCTAssertLessThanOrEqual(grayHit?.score ?? 0, 0.45)

        var blueCanvas = makeCanvas(width: 240, height: 180, scale: 1.0, bg: (36, 38, 44))
        blueCanvas = paste(icon: blueDecoy, onto: blueCanvas, atX: 80, atY: 60)
        let blueHit = TemplateMatcher.match(template: tpl, in: blueCanvas, roi: CGRect(x: 0, y: 0, width: 240, height: 180), baseScale: 1.0, allowInvert: false)
        XCTAssertLessThanOrEqual(blueHit?.score ?? 0, 0.45)
    }

    func testPostVerifyRetryReclicksAndSucceedsOnSecondAttempt() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-pv-retry-\(UUID().uuidString)", isDirectory: true)
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-pv-retry-fail-\(UUID().uuidString)", isDirectory: true)
        AppLogger.shared.configure(logFileURL: failDir.appendingPathComponent("test.log"))
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))

        let step2ROI = ROIRule(fromLeft: 120, fromTop: -20, width: 170, height: 70)
        let registry = SpecRegistry(specsDir: specsDir)
        let specToSave = AnchorSpec(
            name: "pv-retry-rule",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 205, fromTop: 15, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(kind: .template, roi: step2ROI, templateScale: 1.0, minScore: 0.75, allowInvert: false),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 20,
                timeoutMs: 120,
                intervalMs: 40,
                maxRetries: 2,
                retryDelayMs: 30,
                templateScale: 1.0,
                minScore: 0.80,
                allowInvert: false,
                roi: step2ROI
            )
        )

        _ = try registry.saveRule(
            slug: "pv-retry-rule",
            spec: specToSave,
            anchorPNG: encodePNG(frame: anchorIcon, dpi: 72),
            targetPNG: encodePNG(frame: targetIcon, dpi: 72),
            successPNG: encodePNG(frame: successIcon, dpi: 72)
        )
        let reloaded = try XCTUnwrap(registry.spec(named: "pv-retry-rule"))
        XCTAssertEqual(reloaded.postVerify?.maxRetries, 2)
        XCTAssertEqual(reloaded.postVerify?.retryDelayMs, 30)

        let anchor2x = drawGlyphIcon(size: 56, kind: "anchor_gear", bg: (242, 244, 248))
        let target2x = drawGlyphIcon(size: 56, kind: "target_play", bg: (242, 244, 248))
        let success2x = drawGlyphIcon(size: 56, kind: "success_check", bg: (242, 244, 248))

        var beforeFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        beforeFrame = paste(icon: anchor2x, onto: beforeFrame, atX: 180, atY: 280)
        beforeFrame = paste(icon: target2x, onto: beforeFrame, atX: 500, atY: 280)

        var afterFrame = makeCanvas(width: 1280, height: 800, scale: 2.0)
        afterFrame = paste(icon: anchor2x, onto: afterFrame, atX: 180, atY: 280)
        afterFrame = paste(icon: success2x, onto: afterFrame, atX: 500, atY: 280)

        final class ClickCounter: @unchecked Sendable {
            let lock = NSLock()
            var count = 0
        }
        final class ProgressLog: @unchecked Sendable {
            let lock = NSLock()
            var messages: [String] = []
        }

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let counter = ClickCounter()
        let progressLog = ProgressLog()
        let finalFrame = afterFrame

        input.onClick = { _ in
            let n = counter.lock.withLock {
                counter.count += 1
                return counter.count
            }
            // 第 1 次点击后故意保持原画面让第 1 轮图 3 验收失败；第 2 次重点击后切为图 3 成功画面
            if n >= 2 {
                screen.update(finalFrame)
            }
        }

        let engine = ActionEngine(screen: screen, input: input)
        let res = await engine.act(
            request: ActRequest(spec: reloaded.name, stableFrames: 1),
            spec: reloaded,
            requestId: "test-pv-retry",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) },
            onProgress: { msg in
                progressLog.lock.withLock { progressLog.messages.append(msg) }
            }
        )

        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.status, .succeeded)
        XCTAssertEqual(res.attempts, 2)
        XCTAssertEqual(input.clicks.count, 2)
        XCTAssertGreaterThanOrEqual(res.postVerifyScore ?? 0, 0.80)
        let msgs = progressLog.lock.withLock { progressLog.messages }
        XCTAssertEqual(msgs.count, 1)
        XCTAssertTrue(msgs[0].contains("第 1 次点击验收未通过"))
    }

    func testMouseTrajectoryIsSmoothCurvedAndConvergesExactly() {
        let start = CGPoint(x: 100, y: 120)
        let end = CGPoint(x: 980, y: 640)
        let waypoints = MouseTrajectory.generate(from: start, to: end, seed: 42)

        XCTAssertGreaterThanOrEqual(waypoints.count, 24)
        let totalMs = waypoints.reduce(0) { $0 + $1.delayMs }
        XCTAssertGreaterThanOrEqual(totalMs, 250)
        XCTAssertLessThanOrEqual(totalMs, 600)

        let last = waypoints.last!
        XCTAssertEqual(last.point.x, end.x, accuracy: 0.001)
        XCTAssertEqual(last.point.y, end.y, accuracy: 0.001)
        XCTAssertEqual(last.delayMs, 0)

        // 计算到起点→终点直线的最大垂直偏移，确认是一条真实贝塞尔弧线而非直线
        let dx = Double(end.x - start.x)
        let dy = Double(end.y - start.y)
        let dist = hypot(dx, dy)
        var maxDev = 0.0
        for wp in waypoints {
            let perp = abs(dy * Double(wp.point.x - start.x) - dx * Double(wp.point.y - start.y)) / dist
            if perp > maxDev { maxDev = perp }
        }
        XCTAssertGreaterThan(maxDev, 15.0, "拟人轨迹应有明显的弧度而不是生硬直线")

        // 验证 S 型加减速特性：中段步长明显大于起止两端步长，且无瞬移大跳跃
        var stepDists: [Double] = []
        var prev = start
        for wp in waypoints {
            stepDists.append(hypot(Double(wp.point.x - prev.x), Double(wp.point.y - prev.y)))
            prev = wp.point
        }
        let maxStep = stepDists.max() ?? 0
        XCTAssertLessThan(maxStep, dist * 0.12)
        let headAvg = stepDists.prefix(4).reduce(0, +) / 4.0
        let tailAvg = stepDists.suffix(4).reduce(0, +) / 4.0
        let midIdx = stepDists.count / 2
        let midAvg = stepDists[(midIdx - 2)...(midIdx + 1)].reduce(0, +) / 4.0
        XCTAssertGreaterThan(midAvg, headAvg * 1.5)
        XCTAssertGreaterThan(midAvg, tailAvg * 2.0)
    }

    func testMouseTrajectoryOvershootAndCorrectionConvergesToTarget() {
        let start = CGPoint(x: 100, y: 120)
        let end = CGPoint(x: 980, y: 640)
        let waypoints = MouseTrajectory.generate(
            from: start,
            to: end,
            overshootProbability: 1.0,
            seed: 77
        )

        XCTAssertGreaterThanOrEqual(waypoints.count, 27)
        let last = waypoints.last!
        XCTAssertEqual(last.point.x, end.x, accuracy: 0.001)
        XCTAssertEqual(last.point.y, end.y, accuracy: 0.001)
        XCTAssertEqual(last.delayMs, 0)

        let dx = Double(end.x - start.x)
        let dy = Double(end.y - start.y)
        let dist = hypot(dx, dy)
        let ux = dx / dist
        let uy = dy / dist

        let maxProj = waypoints.map { wp in
            Double(wp.point.x - start.x) * ux + Double(wp.point.y - start.y) * uy
        }.max() ?? 0
        XCTAssertGreaterThan(maxProj, dist + 3.0, "开启过冲后轨迹应真实略微冲过目标再回拉")
        XCTAssertLessThan(maxProj, dist + 16.0, "过冲幅度应克制自然，不应飞离目标区")
    }

    func testMouseTrajectorySmoothnessWithoutSawtoothJitter() {
        let start = CGPoint(x: 80, y: 140)
        let end = CGPoint(x: 920, y: 560)
        let waypoints = MouseTrajectory.generate(
            from: start,
            to: end,
            overshootProbability: 0.0,
            seed: 101
        )

        var vectors: [CGVector] = []
        var prev = start
        for wp in waypoints {
            vectors.append(CGVector(dx: wp.point.x - prev.x, dy: wp.point.y - prev.y))
            prev = wp.point
        }

        let lo = max(1, vectors.count / 5)
        let hi = min(vectors.count - 1, (vectors.count * 4) / 5)
        var minCosine = 1.0
        for i in lo..<hi {
            let v1 = vectors[i - 1]
            let v2 = vectors[i]
            let m1 = hypot(Double(v1.dx), Double(v1.dy))
            let m2 = hypot(Double(v2.dx), Double(v2.dy))
            if m1 > 2.0 && m2 > 2.0 {
                let cosSim = (Double(v1.dx * v2.dx + v1.dy * v2.dy)) / (m1 * m2)
                if cosSim < minCosine { minCosine = cosSim }
            }
        }
        XCTAssertGreaterThan(minCosine, 0.85, "连续步进方向应顺滑一致，无高频锯齿抖动")
    }

    func testHumanClickTimingAndLandingOffsetStayBoundedAndVaried() {
        var offsets: [(Double, Double)] = []
        var pauses: Set<Int> = []

        for s in UInt64(1)...UInt64(30) {
            let timing = MouseTrajectory.humanClickTiming(baseHoldMs: 55, seed: s)
            let landingR = hypot(Double(timing.landingOffset.dx), Double(timing.landingOffset.dy))
            let driftR = hypot(Double(timing.pressDrift.dx), Double(timing.pressDrift.dy))

            XCTAssertLessThanOrEqual(landingR, 2.601)
            XCTAssertLessThanOrEqual(driftR, 0.701)
            XCTAssertTrue((45...125).contains(timing.preClickPauseMs))
            XCTAssertTrue((34...145).contains(timing.holdMs))
            XCTAssertTrue((55...118).contains(timing.interClickGapMs))
            XCTAssertTrue((65...138).contains(timing.postClickRestorePauseMs))

            offsets.append((Double(timing.landingOffset.dx), Double(timing.landingOffset.dy)))
            pauses.insert(timing.preClickPauseMs)
        }

        XCTAssertGreaterThan(pauses.count, 5, "每次点击的按前停顿应呈现真实人类起伏变化")
        let uniqueOffsets = Set(offsets.map { "\(Int(($0.0 * 100).rounded()))_\(Int(($0.1 * 100).rounded()))" })
        XCTAssertGreaterThan(uniqueOffsets.count, 10, "每次点击落点应有微幅随机分散，避免锤击同一像素")
    }

    func testFullActAutoRecoversAndPersistsMismatchedTemplateScales() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-mismatch-scale-\(UUID().uuidString)", isDirectory: true)
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-mismatch-scale-fail-\(UUID().uuidString)", isDirectory: true)
        AppLogger.shared.configure(logFileURL: failDir.appendingPathComponent("test.log"))
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        // 构造 @1x 截图模板，但刻意把图 2、图 3 保存为错误的 templateScale = 2.0（复现未单独校准前直接跑完整测试的场景）
        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))

        let step2ROI = ROIRule(fromLeft: 80, fromTop: -24, width: 180, height: 80)
        let registry = SpecRegistry(specsDir: specsDir)
        let specToSave = AnchorSpec(
            name: "mismatch-scale",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 170, fromTop: 14, referenceAnchorHeight: 28, targetSize: 14),
            secondary: SecondaryRule(
                kind: .template,
                roi: step2ROI,
                templateScale: 2.0,
                minScore: 0.72,
                scales: TemplateMatcher.defaultROIScales,
                allowInvert: false
            ),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 20,
                timeoutMs: 300,
                intervalMs: 40,
                maxRetries: 1,
                retryDelayMs: 30,
                templateScale: 2.0,
                minScore: 0.75,
                allowInvert: false,
                roi: step2ROI
            )
        )

        _ = try registry.saveRule(
            slug: "mismatch-scale",
            spec: specToSave,
            anchorPNG: encodePNG(frame: anchorIcon, dpi: 72),
            targetPNG: encodePNG(frame: targetIcon, dpi: 72),
            successPNG: encodePNG(frame: successIcon, dpi: 72)
        )
        let loaded = try XCTUnwrap(registry.spec(named: "mismatch-scale"))
        XCTAssertEqual(loaded.secondary?.templateScale, 2.0)
        XCTAssertEqual(loaded.postVerify?.templateScale, 2.0)

        var beforeFrame = makeCanvas(width: 640, height: 400, scale: 1.0)
        beforeFrame = paste(icon: anchorIcon, onto: beforeFrame, atX: 100, atY: 160)
        beforeFrame = paste(icon: targetIcon, onto: beforeFrame, atX: 260, atY: 160)

        var afterFrame = makeCanvas(width: 640, height: 400, scale: 1.0)
        afterFrame = paste(icon: anchorIcon, onto: afterFrame, atX: 100, atY: 160)
        afterFrame = paste(icon: successIcon, onto: afterFrame, atX: 260, atY: 160)

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let nextFrame = afterFrame
        input.onClick = { _ in screen.update(nextFrame) }

        let engine = ActionEngine(screen: screen, input: input)
        let res = await engine.act(
            request: ActRequest(spec: loaded.name, stableFrames: 1, maxActRetries: 1),
            spec: loaded,
            requestId: "test-mismatch-auto-recover",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) }
        )

        XCTAssertTrue(res.ok, "即使未提前单独测试图1/2/3，完整执行也应自动容错 @1x/@2x 一次成功")
        XCTAssertEqual(res.status, .succeeded)
        XCTAssertEqual(res.attempts, 1)
        XCTAssertEqual(res.calibratedScales?.target, 1.0)
        XCTAssertEqual(res.calibratedScales?.success, 1.0)

        try registry.updateTemplateScales(
            file: "mismatch-scale.json",
            anchorScale: res.calibratedScales?.anchor,
            targetScale: res.calibratedScales?.target,
            successScale: res.calibratedScales?.success
        )
        let persisted = try XCTUnwrap(registry.spec(named: "mismatch-scale"))
        XCTAssertEqual(persisted.secondary?.templateScale, 1.0)
        XCTAssertEqual(persisted.postVerify?.templateScale, 1.0)
    }

    func testCombinedPostVerifyPassesWhenTargetDisappearsEvenIfStep3Missed() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-comb-target-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: specsDir) }

        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))
        let step2ROI = ROIRule(fromLeft: 80, fromTop: -24, width: 180, height: 80)

        let registry = SpecRegistry(specsDir: specsDir)
        let specToSave = AnchorSpec(
            name: "combined-target-gone",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 170, fromTop: 14, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(kind: .template, roi: step2ROI, templateScale: 1.0, minScore: 0.72, allowInvert: false),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 20,
                timeoutMs: 240,
                intervalMs: 40,
                maxRetries: 0,
                templateScale: 1.0,
                minScore: 0.80,
                allowInvert: false,
                roi: step2ROI,
                alsoPassIfTargetDisappeared: true
            )
        )

        _ = try registry.saveRule(
            slug: "combined-target-gone",
            spec: specToSave,
            anchorPNG: encodePNG(frame: anchorIcon, dpi: 72),
            targetPNG: encodePNG(frame: targetIcon, dpi: 72),
            successPNG: encodePNG(frame: successIcon, dpi: 72)
        )
        let loaded = try XCTUnwrap(registry.spec(named: "combined-target-gone"))
        XCTAssertEqual(loaded.postVerify?.alsoPassIfTargetDisappeared, true)

        var beforeFrame = makeCanvas(width: 640, height: 400, scale: 1.0, bg: (242, 244, 248))
        beforeFrame = paste(icon: anchorIcon, onto: beforeFrame, atX: 100, atY: 160)
        beforeFrame = paste(icon: targetIcon, onto: beforeFrame, atX: 260, atY: 160)

        // 点击后：图 2 彻底消失，但图 3 成功态一闪而过未出现在画面上 → 组合验收应通过
        var goneFrame = makeCanvas(width: 640, height: 400, scale: 1.0, bg: (242, 244, 248))
        goneFrame = paste(icon: anchorIcon, onto: goneFrame, atX: 100, atY: 160)

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let nextFrame = goneFrame
        input.onClick = { _ in screen.update(nextFrame) }

        let engine = ActionEngine(screen: screen, input: input)
        let res = await engine.act(
            request: ActRequest(spec: loaded.name, stableFrames: 1, maxActRetries: 0),
            spec: loaded,
            requestId: "test-comb-pass",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) }
        )
        XCTAssertTrue(res.ok, "图 3 未出现但图 2 已消失时，组合验收应立即通过")
        XCTAssertTrue(res.diagnostic?.contains("原目标图 2 已消失") == true)

        // 负例：如果图 2 既没消失、图 3 也没出现，则必须判定失败
        let staticScreen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let failEngine = ActionEngine(screen: staticScreen, input: PipelineMockInput())
        let failRes = await failEngine.act(
            request: ActRequest(spec: loaded.name, stableFrames: 1, maxActRetries: 0),
            spec: loaded,
            requestId: "test-comb-fail",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) }
        )
        XCTAssertFalse(failRes.ok, "图 2 还在且图 3 也未出现时，组合验收不能误判成功")
    }

    func testCombinedPostVerifyCustomDisappearTemplateRoundTripsAndPasses() async throws {
        let specsDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-comb-custom-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: specsDir) }

        let anchorIcon = drawGlyphIcon(size: 28, kind: "anchor_gear", bg: (242, 244, 248))
        let targetIcon = drawGlyphIcon(size: 28, kind: "target_play", bg: (242, 244, 248))
        let successIcon = drawGlyphIcon(size: 28, kind: "success_check", bg: (242, 244, 248))
        // 使用红色方块徽标作为额外“指定消失图”（在 ROI 内，点击后它消失但图 2 保留、图 3 不出现）
        var badgePx = [UInt8](repeating: 255, count: 24 * 24 * 4)
        for y in 0..<24 {
            for x in 0..<24 {
                let idx = (y * 24 + x) * 4
                let inDiamond = abs(x - 12) + abs(y - 12) <= 8
                let c: (UInt8, UInt8, UInt8) = inDiamond ? (220, 48, 36) : (242, 244, 248)
                badgePx[idx] = c.0; badgePx[idx + 1] = c.1; badgePx[idx + 2] = c.2; badgePx[idx + 3] = 255
            }
        }
        let customDisappearIcon = ScreenFrame(pixels: badgePx, width: 24, height: 24, scale: 1.0)

        let step2ROI = ROIRule(fromLeft: 80, fromTop: -30, width: 220, height: 96)
        let registry = SpecRegistry(specsDir: specsDir)
        let specToSave = AnchorSpec(
            name: "combined-custom-gone",
            anchorMode: .template,
            anchorTemplateScale: 1.0,
            anchorMinScore: 0.72,
            color: ColorRule(),
            shape: ShapeRule(minWidth: 16, maxWidth: 48, minHeight: 16, maxHeight: 48, minArea: 200, maxArea: 2500, minAspect: 0.6, maxAspect: 1.5, minFillRatio: 0.4, dilateIterations: 1),
            offset: OffsetRule(fromLeft: 170, fromTop: 14, referenceAnchorHeight: 28, targetSize: 28),
            secondary: SecondaryRule(kind: .template, roi: step2ROI, templateScale: 1.0, minScore: 0.72, allowInvert: false),
            postVerify: PostVerifyConfig(
                kind: .successTemplate,
                delayMs: 20,
                timeoutMs: 240,
                intervalMs: 40,
                maxRetries: 0,
                templateScale: 1.0,
                minScore: 0.80,
                allowInvert: false,
                roi: step2ROI,
                disappearTemplateScale: 1.0,
                disappearMinScore: 0.68,
                disappearAllowInvert: false
            )
        )

        _ = try registry.saveRule(
            slug: "combined-custom-gone",
            spec: specToSave,
            anchorPNG: encodePNG(frame: anchorIcon, dpi: 72),
            targetPNG: encodePNG(frame: targetIcon, dpi: 72),
            successPNG: encodePNG(frame: successIcon, dpi: 72),
            disappearPNG: encodePNG(frame: customDisappearIcon, dpi: 72)
        )
        let loaded = try XCTUnwrap(registry.spec(named: "combined-custom-gone"))
        XCTAssertEqual(loaded.postVerify?.disappearTemplate, "assets/combined-custom-gone/disappear.png")
        XCTAssertNotNil(loaded.postVerify?.loadedDisappearTemplate)

        var beforeFrame = makeCanvas(width: 640, height: 400, scale: 1.0, bg: (242, 244, 248))
        beforeFrame = paste(icon: anchorIcon, onto: beforeFrame, atX: 100, atY: 160)
        beforeFrame = paste(icon: targetIcon, onto: beforeFrame, atX: 210, atY: 160)
        beforeFrame = paste(icon: customDisappearIcon, onto: beforeFrame, atX: 265, atY: 162)

        // 点击后图 2 仍在、图 3 未出现，但指定徽标已消失
        var afterFrame = makeCanvas(width: 640, height: 400, scale: 1.0, bg: (242, 244, 248))
        afterFrame = paste(icon: anchorIcon, onto: afterFrame, atX: 100, atY: 160)
        afterFrame = paste(icon: targetIcon, onto: afterFrame, atX: 210, atY: 160)

        let screen = PipelineMockScreen(snapshot: DisplaySnapshot(displayID: 1, frame: beforeFrame))
        let input = PipelineMockInput()
        let nextFrame = afterFrame
        input.onClick = { _ in screen.update(nextFrame) }

        let engine = ActionEngine(screen: screen, input: input)
        let res = await engine.act(
            request: ActRequest(spec: loaded.name, stableFrames: 1, maxActRetries: 0),
            spec: loaded,
            requestId: "test-comb-custom-pass",
            templateResolver: { p, s in try registry.resolveTemplate(at: p, scale: s) }
        )
        XCTAssertTrue(res.ok, "指定图已消失时组合验收应通过")
        XCTAssertTrue(res.diagnostic?.contains("指定图已消失") == true)
    }
}
