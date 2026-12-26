import XCTest
import Network
@testable import VisualAnchorCore
@testable import VisualAnchorServer

private final class SlowMockScreenProvider: ScreenProvider, @unchecked Sendable {
    var frame: ScreenFrame
    var delayMs: Int

    init(frame: ScreenFrame, delayMs: Int = 0) {
        self.frame = frame
        self.delayMs = delayMs
    }

    func hasScreenCapturePermission() -> Bool { true }
    func isScreenLocked() -> Bool { false }
    func captureAllDisplays() async throws -> [DisplaySnapshot] {
        if delayMs > 0 {
            try await Task.sleep(for: .milliseconds(delayMs))
        }
        return [DisplaySnapshot(displayID: 1, frame: frame)]
    }
}

private final class SlowMockInputInjector: InputInjector, @unchecked Sendable {
    private let lock = NSLock()
    var clickDelayMs: Int
    private(set) var clickCountTotal = 0

    init(clickDelayMs: Int = 0) {
        self.clickDelayMs = clickDelayMs
    }

    func hasAccessibilityPermission() -> Bool { true }
    func click(at point: CGPoint, clickCount: Int, holdMs: Int, restoreCursor: Bool) async throws {
        if clickDelayMs > 0 {
            try await Task.sleep(for: .milliseconds(clickDelayMs))
        }
        lock.withLock {
            clickCountTotal += 1
        }
    }
}

private func makeServerTestFrame() -> ScreenFrame {
    let w = 240, h = 180
    var px = [UInt8](repeating: 240, count: w * h * 4)
    for i in 0..<(w * h) { px[i * 4 + 3] = 255 }
    for y in 20..<40 {
        for x in 20..<40 {
            let idx = (y * w + x) * 4
            px[idx] = 0; px[idx + 1] = 180; px[idx + 2] = 70; px[idx + 3] = 255
        }
    }
    return ScreenFrame(pixels: px, width: w, height: h, scale: 1.0)
}

private func makeServerSpecsDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("va-specs-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let spec = AnchorSpec(
        name: "btn-test",
        color: ColorRule(minRed: 0, maxRed: 40, minGreen: 150, maxGreen: 220, minBlue: 40, maxBlue: 110),
        shape: ShapeRule(
            minWidth: 16, maxWidth: 32, minHeight: 16, maxHeight: 32,
            minArea: 250, maxArea: 1024, minAspect: 0.8, maxAspect: 1.25,
            minFillRatio: 0.8, dilateIterations: 0
        ),
        offset: OffsetRule(fromLeft: 50, fromTop: 10, referenceAnchorHeight: 20, targetSize: 20)
    )
    let data = try JSONEncoder().encode(spec)
    try data.write(to: dir.appendingPathComponent("btn_test.json"))
    return dir
}

final class HTTPServerIntegrationTests: XCTestCase {

    func testHealthAuthAndPendingActUntilCompletion() async throws {
        let specsDir = try makeServerSpecsDir()
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-fail-\(UUID().uuidString)", isDirectory: true)
        let testLogURL = failDir.appendingPathComponent("test.log")
        AppLogger.shared.configure(logFileURL: testLogURL)
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        let registry = SpecRegistry(specsDir: specsDir)
        registry.reload()
        let screen = SlowMockScreenProvider(frame: makeServerTestFrame(), delayMs: 25)
        let input = SlowMockInputInjector(clickDelayMs: 220)
        let engine = ActionEngine(screen: screen, input: input)
        let server = HTTPServer(
            host: "127.0.0.1",
            port: 0,
            authToken: "secret-xyz",
            engine: engine,
            registry: registry,
            screen: screen,
            input: input,
            failureRecorder: FailureRecorder(rootDir: failDir)
        )
        let port = try await server.start()
        defer { server.stop() }

        // 1. /health 无需鉴权
        let (healthData, healthResp) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)/health")!)
        XCTAssertEqual((healthResp as? HTTPURLResponse)?.statusCode, 200)
        let health = try JSONDecoder().decode(HealthResponse.self, from: healthData)
        XCTAssertTrue(health.ok)
        XCTAssertTrue(health.authRequired)
        XCTAssertEqual(health.specsLoaded, 1)

        // 2. /v1/* 未带 Token 返回 401
        var unauthReq = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/specs")!)
        unauthReq.httpMethod = "GET"
        let (_, unauthResp) = try await URLSession.shared.data(for: unauthReq)
        XCTAssertEqual((unauthResp as? HTTPURLResponse)?.statusCode, 401)

        // 3. /v1/act 同步 Pending 阻塞直到点击完成才 response（>= 220ms）
        var actReq = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/act")!)
        actReq.httpMethod = "POST"
        actReq.setValue("Bearer secret-xyz", forHTTPHeaderField: "Authorization")
        actReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        actReq.httpBody = try JSONEncoder().encode(ActRequest(spec: "btn-test", stableFrames: 1))

        let t0 = ContinuousClock.now
        let (actData, actResp) = try await URLSession.shared.data(for: actReq)
        let elapsed = ContinuousClock.now - t0

        XCTAssertEqual((actResp as? HTTPURLResponse)?.statusCode, 200)
        let decoded = try JSONDecoder().decode(ActionResponse.self, from: actData)
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.status, .succeeded)
        XCTAssertEqual(input.clickCountTotal, 1)
        XCTAssertGreaterThanOrEqual(elapsed, .milliseconds(200))
    }

    func testConcurrentQueueAndRejectBusyPolicy() async throws {
        let specsDir = try makeServerSpecsDir()
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-fail-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        let registry = SpecRegistry(specsDir: specsDir)
        registry.reload()
        let screen = SlowMockScreenProvider(frame: makeServerTestFrame(), delayMs: 10)
        let input = SlowMockInputInjector(clickDelayMs: 250)
        let engine = ActionEngine(screen: screen, input: input)
        let server = HTTPServer(
            host: "127.0.0.1", port: 0, authToken: nil,
            engine: engine, registry: registry, screen: screen, input: input,
            failureRecorder: FailureRecorder(rootDir: failDir)
        )
        let port = try await server.start()
        defer { server.stop() }

        @Sendable func sendAct(policy: BusyPolicy) async throws -> (Int, ActionResponse) {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/act")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(
                ActRequest(spec: "btn-test", timeoutMs: 3000, stableFrames: 1, busyPolicy: policy)
            )
            let (data, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            return (code, try JSONDecoder().decode(ActionResponse.self, from: data))
        }

        // 先发起一个慢请求占住锁，然后立刻发一个 reject 请求（应直接返回 429 busy）
        async let first = sendAct(policy: .queue)
        try await Task.sleep(for: .milliseconds(40))
        let (rejectCode, rejectBody) = try await sendAct(policy: .reject)
        XCTAssertEqual(rejectCode, 429)
        XCTAssertEqual(rejectBody.status, .busy)

        // 再发一个排队请求，应等待第一个完成后串行成功
        let (queuedCode, queuedBody) = try await sendAct(policy: .queue)
        let (firstCode, firstBody) = try await first
        XCTAssertEqual(firstCode, 200)
        XCTAssertTrue(firstBody.ok)
        XCTAssertEqual(queuedCode, 200)
        XCTAssertTrue(queuedBody.ok)
        XCTAssertEqual(input.clickCountTotal, 2)
    }

    func testClientDisconnectCancelsPendingTaskAndReleasesLock() async throws {
        let specsDir = try makeServerSpecsDir()
        let failDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-fail-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: specsDir)
            try? FileManager.default.removeItem(at: failDir)
        }

        let registry = SpecRegistry(specsDir: specsDir)
        registry.reload()
        // 构造一个找不到目标的空白画面，让 locate 处于长时间 Pending 轮询
        var blank = [UInt8](repeating: 255, count: 100 * 100 * 4)
        for i in 0..<(100 * 100) {
            blank[i * 4] = 240; blank[i * 4 + 1] = 240; blank[i * 4 + 2] = 240
        }
        let blankFrame = ScreenFrame(pixels: blank, width: 100, height: 100, scale: 1.0)
        let screen = SlowMockScreenProvider(frame: blankFrame, delayMs: 20)
        let input = SlowMockInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        let server = HTTPServer(
            host: "127.0.0.1", port: 0, authToken: nil,
            engine: engine, registry: registry, screen: screen, input: input,
            failureRecorder: FailureRecorder(rootDir: failDir)
        )
        let port = try await server.start()
        defer { server.stop() }

        // 用原始 NWConnection 发出长超时的 locate 请求，然后在 80ms 后主动挂断
        let conn = NWConnection(
            host: NWEndpoint.Host("127.0.0.1"),
            port: NWEndpoint.Port(rawValue: port)!,
            using: .tcp
        )
        let q = DispatchQueue(label: "test.disconnect")
        conn.start(queue: q)
        let body = try JSONEncoder().encode(LocateRequest(spec: "btn-test", timeoutMs: 10_000, intervalMs: 50))
        let reqText = "POST /v1/locate HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\n\r\n"
        var packet = Data(reqText.utf8)
        packet.append(body)

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            conn.send(content: packet, completion: .contentProcessed { err in
                if let err { cont.resume(throwing: err) } else { cont.resume() }
            })
        }

        try await Task.sleep(for: .milliseconds(100))
        // 确认此时服务确实在 Pending 占用锁
        let busyDuringRequest = await engine.gate.isBusy
        XCTAssertTrue(busyDuringRequest)

        // 客户端强行关闭连接
        conn.cancel()

        // 服务端应在极短时间内感知断连、取消 Pending 任务并释放锁
        var released = false
        for _ in 0..<30 {
            if await !engine.gate.isBusy {
                released = true
                break
            }
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(released, "客户端断开连接后服务端应及时取消任务并释放执行锁")
    }
}
