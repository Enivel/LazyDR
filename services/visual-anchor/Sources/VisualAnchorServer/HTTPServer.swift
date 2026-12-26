import Foundation
import Network
import VisualAnchorCore

public struct HealthResponse: Codable, Sendable {
    public let ok: Bool
    public let service: String
    public let screenCapturePermission: Bool
    public let accessibilityPermission: Bool
    public let screenLocked: Bool
    public let busy: Bool
    public let queueDepth: Int
    public let authRequired: Bool
    public let specsLoaded: Int
    public let specsDir: String
    public let failureDir: String
}

public struct SpecsListResponse: Codable, Sendable {
    public let ok: Bool
    public let specs: [SpecInfo]
}

/// 基于 Network.framework 的本地 HTTP/1.1 服务：
/// - 严格绑定 127.0.0.1（支持端口 0 自动分配供测试使用）
/// - 可选 Bearer Token 鉴权（保护 /v1/* 免受本地网页 CSRF 误控鼠标）
/// - 同步 Pending 执行，若客户端中途断开连接则自动取消任务并释放执行锁
public final class HTTPServer: @unchecked Sendable {
    public let host: String
    public let requestedPort: UInt16
    public let authToken: String?
    public let engine: ActionEngine
    public let registry: SpecRegistry
    public let screen: ScreenProvider
    public let input: InputInjector
    public let failureRecorder: FailureRecorder
    public let onActivityChange: (@Sendable (_ busy: Bool, _ detail: String?) -> Void)?

    private let queue = DispatchQueue(label: "ai.visualanchor.http", qos: .userInitiated)
    private var listener: NWListener?
    private(set) public var boundPort: UInt16?

    public init(
        host: String = "127.0.0.1",
        port: UInt16 = 17320,
        authToken: String? = nil,
        engine: ActionEngine,
        registry: SpecRegistry,
        screen: ScreenProvider,
        input: InputInjector,
        failureRecorder: FailureRecorder,
        onActivityChange: (@Sendable (_ busy: Bool, _ detail: String?) -> Void)? = nil
    ) {
        self.host = host
        self.requestedPort = port
        let trimmed = authToken?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.authToken = (trimmed?.isEmpty == false) ? trimmed : nil
        self.engine = engine
        self.registry = registry
        self.screen = screen
        self.input = input
        self.failureRecorder = failureRecorder
        self.onActivityChange = onActivityChange
    }

    public func start() async throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: NWEndpoint.Host(host),
            port: requestedPort == 0 ? .any : NWEndpoint.Port(rawValue: requestedPort)!
        )

        let listener = try NWListener(using: params)
        self.listener = listener

        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<UInt16, Error>) in
            final class StartState: @unchecked Sendable {
                let lock = NSLock()
                var resumed = false
            }
            let state = StartState()

            listener.stateUpdateHandler = { [weak self] nwState in
                state.lock.lock()
                defer { state.lock.unlock() }
                switch nwState {
                case .ready:
                    let actualPort = listener.port?.rawValue ?? self?.requestedPort ?? 0
                    self?.boundPort = actualPort
                    if !state.resumed {
                        state.resumed = true
                        cont.resume(returning: actualPort)
                    }
                case .failed(let err):
                    if !state.resumed {
                        state.resumed = true
                        cont.resume(throwing: err)
                    }
                case .cancelled:
                    if !state.resumed {
                        state.resumed = true
                        cont.resume(throwing: CancellationError())
                    }
                default:
                    break
                }
            }

            listener.newConnectionHandler = { [weak self] connection in
                self?.handleConnection(connection)
            }

            listener.start(queue: self.queue)
        }
    }

    public func stop() {
        listener?.cancel()
        listener = nil
    }

    // MARK: - 连接读取与断开取消

    private struct RawHTTPRequest {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data
    }

    private enum ReadError: Error {
        case closed
        case malformed(String)
        case payloadTooLarge
    }

    private func handleConnection(_ conn: NWConnection) {
        conn.start(queue: queue)

        Task { [weak self] in
            guard let self else {
                conn.cancel()
                return
            }
            let req: RawHTTPRequest
            do {
                req = try await self.readRequest(on: conn)
            } catch ReadError.payloadTooLarge {
                await self.sendJSON(conn: conn, statusCode: 413, reason: "Payload Too Large", body: Data("{\"ok\":false,\"error\":\"请求体超过 1MB 上限\"}".utf8))
                return
            } catch ReadError.malformed(let msg) {
                let payload = try? JSONEncoder().encode(["ok": "false", "error": msg])
                await self.sendJSON(conn: conn, statusCode: 400, reason: "Bad Request", body: payload ?? Data("{}".utf8))
                return
            } catch {
                conn.cancel()
                return
            }

            // 创建受断连监控的可取消执行任务（Pending 期间客户端关闭即立即取消执行）
            let workTask = Task<Void, Never> {
                await self.routeAndRespond(req: req, conn: conn)
            }
            self.watchDisconnect(on: conn, taskToCancel: workTask)
            await workTask.value
        }
    }

    private func readRequest(on conn: NWConnection) async throws -> RawHTTPRequest {
        var buffer = Data()
        let maxHeaderBytes = 32 * 1024
        let maxBodyBytes = 1024 * 1024
        var headerEndIndex: Int? = nil
        var contentLength = 0
        var method = ""
        var path = ""
        var headers: [String: String] = [:]

        while true {
            if let endIdx = headerEndIndex {
                let bodyStart = endIdx + 4
                if buffer.count >= bodyStart + contentLength {
                    let body = buffer.subdata(in: bodyStart..<(bodyStart + contentLength))
                    return RawHTTPRequest(method: method, path: path, headers: headers, body: body)
                }
            }

            let chunk = try await receiveChunk(on: conn)
            guard !chunk.isEmpty else {
                throw ReadError.closed
            }
            buffer.append(chunk)

            if headerEndIndex == nil {
                if let range = buffer.range(of: Data("\r\n\r\n".utf8)) {
                    let headerData = buffer.subdata(in: 0..<range.lowerBound)
                    guard let headerText = String(data: headerData, encoding: .utf8) else {
                        throw ReadError.malformed("HTTP 请求头非 UTF-8")
                    }
                    let lines = headerText.components(separatedBy: "\r\n")
                    guard let requestLine = lines.first else {
                        throw ReadError.malformed("缺少请求行")
                    }
                    let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
                    guard parts.count >= 2 else {
                        throw ReadError.malformed("非法请求行")
                    }
                    method = String(parts[0]).uppercased()
                    let rawTarget = String(parts[1])
                    path = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? rawTarget

                    for line in lines.dropFirst() {
                        if let colon = line.firstIndex(of: ":") {
                            let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                            let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                            headers[k] = v
                        }
                    }

                    if let clStr = headers["content-length"], let cl = Int(clStr) {
                        if cl < 0 { throw ReadError.malformed("非法 Content-Length") }
                        if cl > maxBodyBytes { throw ReadError.payloadTooLarge }
                        contentLength = cl
                    }
                    headerEndIndex = range.lowerBound
                } else if buffer.count > maxHeaderBytes {
                    throw ReadError.malformed("HTTP 请求头过长")
                }
            } else if buffer.count > (headerEndIndex! + 4 + maxBodyBytes) {
                throw ReadError.payloadTooLarge
            }
        }
    }

    private func receiveChunk(on conn: NWConnection) async throws -> Data {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
                if let error {
                    cont.resume(throwing: error)
                } else if let data, !data.isEmpty {
                    cont.resume(returning: data)
                } else if isComplete {
                    cont.resume(returning: Data())
                } else {
                    cont.resume(returning: Data())
                }
            }
        }
    }

    /// 在 Pending 执行期间持续监听对端半关闭/断开，一旦断开即取消任务并释放串行锁。
    private func watchDisconnect(on conn: NWConnection, taskToCancel: Task<Void, Never>) {
        func pollEOF() {
            guard !taskToCancel.isCancelled else { return }
            conn.receive(minimumIncompleteLength: 1, maximumLength: 1) { data, _, isComplete, error in
                if error != nil || (isComplete && (data == nil || data!.isEmpty)) {
                    taskToCancel.cancel()
                    return
                }
                // 未关闭且任务仍在运行则继续监听
                if !taskToCancel.isCancelled {
                    pollEOF()
                }
            }
        }
        pollEOF()
    }

    // MARK: - 路由与响应

    private func routeAndRespond(req: RawHTTPRequest, conn: NWConnection) async {
        // /v1/* 统一走可选 Bearer Token 鉴权
        if req.path.hasPrefix("/v1/"), let expected = authToken {
            let authHeader = req.headers["authorization"] ?? ""
            guard Self.constantTimeBearerMatch(header: authHeader, expectedToken: expected) else {
                let err = ActionResponse(
                    ok: false, status: .permissionDenied, requestId: Self.makeRequestId(),
                    spec: "", elapsedMs: 0, attempts: 0, error: "未授权：缺少或无效的 Bearer Token"
                )
                await sendEncodable(conn: conn, statusCode: 401, reason: "Unauthorized", value: err)
                return
            }
        }

        switch (req.method, req.path) {
        case ("GET", "/health"):
            let health = HealthResponse(
                ok: true,
                service: "VisualAnchor",
                screenCapturePermission: screen.hasScreenCapturePermission(),
                accessibilityPermission: input.hasAccessibilityPermission(),
                screenLocked: screen.isScreenLocked(),
                busy: await engine.gate.isBusy,
                queueDepth: await engine.gate.queueDepth,
                authRequired: authToken != nil,
                specsLoaded: registry.listSpecs().count,
                specsDir: registry.specsDir.path,
                failureDir: failureRecorder.rootDir.path
            )
            await sendEncodable(conn: conn, statusCode: 200, reason: "OK", value: health)

        case ("GET", "/v1/specs"):
            let resp = SpecsListResponse(ok: true, specs: registry.listSpecs())
            await sendEncodable(conn: conn, statusCode: 200, reason: "OK", value: resp)

        case ("POST", "/v1/specs/reload"):
            let res = registry.reload()
            await sendEncodable(conn: conn, statusCode: 200, reason: "OK", value: res)

        case ("POST", "/v1/locate"):
            let reqId = Self.makeRequestId()
            let locateReq: LocateRequest
            do {
                locateReq = try JSONDecoder().decode(LocateRequest.self, from: req.body)
            } catch {
                let err = ActionResponse(
                    ok: false, status: .invalidRequest, requestId: reqId,
                    spec: "", elapsedMs: 0, attempts: 0, error: "JSON 解析失败: \(error)"
                )
                await sendEncodable(conn: conn, statusCode: 400, reason: "Bad Request", value: err)
                return
            }

            guard let spec = registry.spec(named: locateReq.spec) else {
                let err = ActionResponse(
                    ok: false, status: .specNotFound, requestId: reqId,
                    spec: locateReq.spec, elapsedMs: 0, attempts: 0,
                    error: "未找到规格「\(locateReq.spec)」"
                )
                await sendEncodable(conn: conn, statusCode: 404, reason: "Not Found", value: err)
                return
            }

            onActivityChange?(true, "locate: \(spec.name)")
            defer { onActivityChange?(false, nil) }

            AppLogger.shared.log("INFO", "HTTP /v1/locate reqId=\(reqId) spec=\(spec.name)")
            let recorder = self.failureRecorder
            let res = await engine.locate(request: locateReq, spec: spec, requestId: reqId) { ctx in
                await recorder.record(ctx)
            }
            AppLogger.shared.log(res.ok ? "INFO" : "WARN", "HTTP /v1/locate reqId=\(reqId) status=\(res.status.rawValue) elapsed=\(res.elapsedMs)ms diag=\(res.diagnostic ?? "")")
            let (code, reason) = Self.httpStatus(for: res.status)
            await sendEncodable(conn: conn, statusCode: code, reason: reason, value: res)

        case ("POST", "/v1/act"):
            let reqId = Self.makeRequestId()
            let actReq: ActRequest
            do {
                actReq = try JSONDecoder().decode(ActRequest.self, from: req.body)
            } catch {
                let err = ActionResponse(
                    ok: false, status: .invalidRequest, requestId: reqId,
                    spec: "", elapsedMs: 0, attempts: 0, error: "JSON 解析失败: \(error)"
                )
                await sendEncodable(conn: conn, statusCode: 400, reason: "Bad Request", value: err)
                return
            }

            guard let spec = registry.spec(named: actReq.spec) else {
                let err = ActionResponse(
                    ok: false, status: .specNotFound, requestId: reqId,
                    spec: actReq.spec, elapsedMs: 0, attempts: 0,
                    error: "未找到规格「\(actReq.spec)」"
                )
                await sendEncodable(conn: conn, statusCode: 404, reason: "Not Found", value: err)
                return
            }

            onActivityChange?(true, "act: \(spec.name)")
            defer { onActivityChange?(false, nil) }

            AppLogger.shared.log("INFO", "HTTP /v1/act reqId=\(reqId) spec=\(spec.name)")
            let reg = self.registry
            let recorder = self.failureRecorder
            let res = await engine.act(
                request: actReq,
                spec: spec,
                requestId: reqId,
                templateResolver: { path, scale in
                    try reg.resolveTemplate(at: path, scale: scale)
                },
                onProgress: { msg in
                    AppLogger.shared.log("WARN", "HTTP /v1/act reqId=\(reqId) \(msg)")
                },
                onFailureDump: { ctx in
                    await recorder.record(ctx)
                }
            )
            AppLogger.shared.log(res.ok ? "INFO" : "WARN", "HTTP /v1/act reqId=\(reqId) status=\(res.status.rawValue) attempts=\(res.attempts) elapsed=\(res.elapsedMs)ms err=\(res.error ?? "")")
            let (code, reason) = Self.httpStatus(for: res.status)
            await sendEncodable(conn: conn, statusCode: code, reason: reason, value: res)

        default:
            let err = ActionResponse(
                ok: false, status: .invalidRequest, requestId: Self.makeRequestId(),
                spec: "", elapsedMs: 0, attempts: 0, error: "不支持的接口 \(req.method) \(req.path)"
            )
            await sendEncodable(conn: conn, statusCode: 404, reason: "Not Found", value: err)
        }
    }

    private func sendEncodable<T: Encodable>(conn: NWConnection, statusCode: Int, reason: String, value: T) async {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = (try? encoder.encode(value)) ?? Data("{\"ok\":false}".utf8)
        await sendJSON(conn: conn, statusCode: statusCode, reason: reason, body: data)
    }

    private func sendJSON(conn: NWConnection, statusCode: Int, reason: String, body: Data) async {
        let header = "HTTP/1.1 \(statusCode) \(reason)\r\n" +
            "Content-Type: application/json; charset=utf-8\r\n" +
            "Content-Length: \(body.count)\r\n" +
            "Connection: close\r\n" +
            "\r\n"
        var packet = Data(header.utf8)
        packet.append(body)

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            conn.send(content: packet, isComplete: true, completion: .contentProcessed { _ in
                conn.cancel()
                cont.resume()
            })
        }
    }

    private static func httpStatus(for status: ActionStatus) -> (Int, String) {
        switch status {
        case .succeeded:        return (200, "OK")
        case .invalidRequest:   return (400, "Bad Request")
        case .permissionDenied: return (403, "Forbidden")
        case .specNotFound:     return (404, "Not Found")
        case .timeout:          return (408, "Request Timeout")
        case .screenLocked:     return (423, "Locked")
        case .busy:             return (429, "Too Many Requests")
        case .cancelled:        return (499, "Client Closed Request")
        case .failed:           return (500, "Internal Server Error")
        }
    }

    private static func makeRequestId() -> String {
        String(UUID().uuidString.prefix(8)).lowercased()
    }

    private static func constantTimeBearerMatch(header: String, expectedToken: String) -> Bool {
        let prefix = "Bearer "
        guard header.count >= prefix.count,
              header.prefix(prefix.count).lowercased() == "bearer " else {
            return false
        }
        let provided = Array(header.dropFirst(prefix.count).utf8)
        let expected = Array(expectedToken.utf8)
        guard provided.count == expected.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<expected.count {
            diff |= provided[i] ^ expected[i]
        }
        return diff == 0
    }
}
