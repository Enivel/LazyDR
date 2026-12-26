import XCTest
import CoreGraphics
@testable import VisualAnchorCore
@testable import VisualAnchorServer

// MARK: - 测试用 Mock 适配器

private final class MockScreenProvider: ScreenProvider, @unchecked Sendable {
    private let lock = NSLock()
    var screenPermission = true
    var locked = false
    var framesQueue: [[DisplaySnapshot]] = []
    var fallbackFrames: [DisplaySnapshot] = []
    var captureDelayMs = 0
    private(set) var captureCount = 0

    func hasScreenCapturePermission() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return screenPermission
    }

    func isScreenLocked() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return locked
    }

    func captureAllDisplays() async throws -> [DisplaySnapshot] {
        if captureDelayMs > 0 {
            try await Task.sleep(for: .milliseconds(captureDelayMs))
        }
        return lock.withLock {
            captureCount += 1
            if !framesQueue.isEmpty {
                return framesQueue.removeFirst()
            }
            return fallbackFrames
        }
    }
}

private final class MockInputInjector: InputInjector, @unchecked Sendable {
    private let lock = NSLock()
    var axPermission = true
    var clickDelayMs = 0
    var onClick: (@Sendable (_ attempt: Int, _ point: CGPoint) -> Void)?
    private(set) var recordedClicks: [CGPoint] = []

    func hasAccessibilityPermission() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return axPermission
    }

    func click(at point: CGPoint, clickCount: Int, holdMs: Int, restoreCursor: Bool) async throws {
        if clickDelayMs > 0 {
            try await Task.sleep(for: .milliseconds(clickDelayMs))
        }
        let (n, cb) = lock.withLock { () -> (Int, (@Sendable (Int, CGPoint) -> Void)?) in
            recordedClicks.append(point)
            return (recordedClicks.count, onClick)
        }
        cb?(n, point)
    }
}

// MARK: - 像素合成工具

private func makeBlankFrame(width: Int = 240, height: Int = 180, scale: Double = 1.0,
                            bg: (UInt8, UInt8, UInt8) = (240, 240, 240)) -> ScreenFrame {
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    for i in 0..<(width * height) {
        let base = i * 4
        pixels[base] = bg.0
        pixels[base + 1] = bg.1
        pixels[base + 2] = bg.2
        pixels[base + 3] = 255
    }
    return ScreenFrame(pixels: pixels, width: width, height: height, scale: scale)
}

private func paintRect(on frame: ScreenFrame, x: Int, y: Int, w: Int, h: Int,
                       rgb: (UInt8, UInt8, UInt8)) -> ScreenFrame {
    var px = frame.pixels
    let x0 = max(0, x), y0 = max(0, y)
    let x1 = min(frame.width, x + w), y1 = min(frame.height, y + h)
    for py in y0..<y1 {
        for pxX in x0..<x1 {
            let idx = (py * frame.width + pxX) * 4
            px[idx] = rgb.0
            px[idx + 1] = rgb.1
            px[idx + 2] = rgb.2
            px[idx + 3] = 255
        }
    }
    return ScreenFrame(pixels: px, width: frame.width, height: frame.height, scale: frame.scale, origin: frame.origin)
}

private func makeTestSpec() -> AnchorSpec {
    AnchorSpec(
        name: "mock-green-btn",
        color: ColorRule(minRed: 0, maxRed: 40, minGreen: 150, maxGreen: 220, minBlue: 40, maxBlue: 110),
        shape: ShapeRule(
            minWidth: 16, maxWidth: 32, minHeight: 16, maxHeight: 32,
            minArea: 250, maxArea: 1024, minAspect: 0.8, maxAspect: 1.25,
            minFillRatio: 0.8, dilateIterations: 0
        ),
        offset: OffsetRule(fromLeft: 50, fromTop: 10, referenceAnchorHeight: 20, targetSize: 20)
    )
}

private func makeCrossTemplate(size: Int = 20) -> TemplateImage {
    var luma = [Float](repeating: 230, count: size * size)
    for y in 0..<size {
        for x in 0..<size {
            if abs(x - size / 2) <= 2 || abs(y - size / 2) <= 2 {
                luma[y * size + x] = 30
            }
        }
    }
    return TemplateImage(luma: luma, width: size, height: size, scale: 1.0)
}

private func paintCross(on frame: ScreenFrame, cx: Int, cy: Int, size: Int = 20) -> ScreenFrame {
    var px = frame.pixels
    let x0 = cx - size / 2
    let y0 = cy - size / 2
    for dy in 0..<size {
        for dx in 0..<size {
            let fx = x0 + dx
            let fy = y0 + dy
            guard fx >= 0, fy >= 0, fx < frame.width, fy < frame.height else { continue }
            let val: UInt8 = (abs(dx - size / 2) <= 2 || abs(dy - size / 2) <= 2) ? 30 : 230
            let idx = (fy * frame.width + fx) * 4
            px[idx] = val; px[idx + 1] = val; px[idx + 2] = val; px[idx + 3] = 255
        }
    }
    return ScreenFrame(pixels: px, width: frame.width, height: frame.height, scale: frame.scale, origin: frame.origin)
}

// MARK: - 测试用例

final class ActionEngineTests: XCTestCase {

    func testPreflightPermissionAndScreenLock() async {
        let screen = MockScreenProvider()
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        screen.screenPermission = false
        let noScreen = await engine.act(request: ActRequest(spec: spec.name), spec: spec, requestId: "t1")
        XCTAssertFalse(noScreen.ok)
        XCTAssertEqual(noScreen.status, .permissionDenied)

        screen.screenPermission = true
        input.axPermission = false
        let noAX = await engine.act(request: ActRequest(spec: spec.name), spec: spec, requestId: "t2")
        XCTAssertFalse(noAX.ok)
        XCTAssertEqual(noAX.status, .permissionDenied)

        // locate 不需要辅助功能权限
        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: paintRect(on: makeBlankFrame(), x: 20, y: 20, w: 20, h: 20, rgb: (0, 180, 70)))]
        let locOk = await engine.locate(request: LocateRequest(spec: spec.name), spec: spec, requestId: "t3")
        XCTAssertTrue(locOk.ok)

        input.axPermission = true
        screen.locked = true
        let lockedRes = await engine.act(request: ActRequest(spec: spec.name), spec: spec, requestId: "t4")
        XCTAssertFalse(lockedRes.ok)
        XCTAssertEqual(lockedRes.status, .screenLocked)
    }

    func testStableFramesDebounceFiltersMovingTarget() async {
        let screen = MockScreenProvider()
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        let f1 = paintRect(on: makeBlankFrame(), x: 20, y: 20, w: 20, h: 20, rgb: (0, 180, 70))
        let f2Moved = paintRect(on: makeBlankFrame(), x: 60, y: 20, w: 20, h: 20, rgb: (0, 180, 70))
        let f3Stable = paintRect(on: makeBlankFrame(), x: 61, y: 20, w: 20, h: 20, rgb: (0, 180, 70))

        screen.framesQueue = [
            [DisplaySnapshot(displayID: 1, frame: f1)],
            [DisplaySnapshot(displayID: 1, frame: f2Moved)],
            [DisplaySnapshot(displayID: 1, frame: f3Stable)],
        ]
        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: f3Stable)]

        let res = await engine.act(
            request: ActRequest(spec: spec.name, timeoutMs: 2000, intervalMs: 30, stableFrames: 2, maxJitterPt: 3.0),
            spec: spec,
            requestId: "stable1"
        )
        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.status, .succeeded)
        XCTAssertEqual(input.recordedClicks.count, 1)
        XCTAssertEqual(input.recordedClicks[0].x, 111.0, accuracy: 1.5)
    }

    func testPostVerifyPixelChangeAndRetryOnFailure() async {
        let screen = MockScreenProvider()
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        let before = paintRect(on: makeBlankFrame(), x: 20, y: 20, w: 20, h: 20, rgb: (0, 180, 70))
        // 第一次点击后画面未变化，第二次点击后目标区(70,30)变成深蓝色
        let afterChanged = paintRect(on: before, x: 55, y: 15, w: 30, h: 30, rgb: (20, 40, 180))

        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: before)]
        input.onClick = { attempt, _ in
            if attempt >= 2 {
                screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: afterChanged)]
            }
        }

        let res = await engine.act(
            request: ActRequest(
                spec: spec.name,
                timeoutMs: 4000,
                intervalMs: 30,
                stableFrames: 1,
                maxActRetries: 2,
                postVerify: PostVerifyConfig(
                    kind: .pixelChange,
                    delayMs: 40,
                    timeoutMs: 220,
                    intervalMs: 50,
                    regionSize: 24,
                    minDiffRatio: 0.25,
                    diffPerPixel: 20
                )
            ),
            spec: spec,
            requestId: "pv-pixel"
        )
        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.attempts, 2)
        XCTAssertGreaterThanOrEqual(res.postVerifyScore ?? 0, 0.25)
    }

    func testPostVerifyTargetDisappeared() async {
        let screen = MockScreenProvider()
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        let before = paintRect(on: makeBlankFrame(), x: 20, y: 20, w: 20, h: 20, rgb: (0, 180, 70))
        let after = makeBlankFrame()
        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: before)]
        input.onClick = { _, _ in
            screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: after)]
        }

        let res = await engine.act(
            request: ActRequest(
                spec: spec.name,
                timeoutMs: 3000,
                intervalMs: 30,
                stableFrames: 1,
                postVerify: PostVerifyConfig(kind: .targetDisappeared, delayMs: 30, timeoutMs: 300, intervalMs: 50)
            ),
            spec: spec,
            requestId: "pv-disappear"
        )
        XCTAssertTrue(res.ok)
        XCTAssertEqual(res.postVerifyScore, 1.0)
    }

    func testPostVerifySuccessTemplate() async {
        let screen = MockScreenProvider()
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        let before = paintRect(on: makeBlankFrame(), x: 20, y: 20, w: 20, h: 20, rgb: (0, 180, 70))
        // 点击点为 (70, 30)，在点击后出现一个十字成功态模板
        let after = paintCross(on: before, cx: 80, cy: 35, size: 20)
        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: before)]
        input.onClick = { _, _ in
            screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: after)]
        }

        let crossTpl = makeCrossTemplate(size: 20)
        let res = await engine.act(
            request: ActRequest(
                spec: spec.name,
                timeoutMs: 3000,
                intervalMs: 30,
                stableFrames: 1,
                postVerify: PostVerifyConfig(
                    kind: .successTemplate,
                    delayMs: 30,
                    timeoutMs: 400,
                    intervalMs: 50,
                    template: "inline-cross",
                    minScore: 0.85
                )
            ),
            spec: spec,
            requestId: "pv-tpl",
            templateResolver: { _, _ in crossTpl }
        )
        XCTAssertTrue(res.ok)
        XCTAssertGreaterThanOrEqual(res.postVerifyScore ?? 0, 0.85)
    }

    func testFailureDumpWritesPNGAndPrunesOldEntries() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-failure-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let recorder = FailureRecorder(rootDir: tmpDir, maxEntries: 2)
        let screen = MockScreenProvider()
        screen.fallbackFrames = [DisplaySnapshot(displayID: 1, frame: makeBlankFrame())]
        let input = MockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let spec = makeTestSpec()

        for i in 1...3 {
            let res = await engine.locate(
                request: LocateRequest(spec: spec.name, timeoutMs: 120, intervalMs: 40),
                spec: spec,
                requestId: "fail-\(i)"
            ) { ctx in
                await recorder.record(ctx)
            }
            XCTAssertFalse(res.ok)
            XCTAssertEqual(res.status, .timeout)
            XCTAssertNotNil(res.failureDumpPath)
            let pngPath = URL(fileURLWithPath: res.failureDumpPath!).appendingPathComponent("frame.png").path
            XCTAssertTrue(FileManager.default.fileExists(atPath: pngPath))
        }

        let dirs = try FileManager.default.contentsOfDirectory(atPath: tmpDir.path)
        XCTAssertEqual(dirs.count, 2)
    }
}
