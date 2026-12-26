import Foundation
import CoreGraphics

/// 全局单通道串行门控（Single-Flight）：防止多个请求同时抢占截屏与鼠标焦点。
public actor SerialExecutionGate {
    private struct Waiter {
        let id: UUID
        let continuation: CheckedContinuation<Bool, Never>
    }

    private var locked = false
    private var waiters: [Waiter] = []

    public init() {}

    public var isBusy: Bool { locked }
    public var queueDepth: Int { waiters.count }

    /// 获取执行锁；`reject` 模式在忙时直接返回 false，`queue` 模式则排队等待直到成功或超时/取消。
    public func acquire(policy: BusyPolicy, deadline: ContinuousClock.Instant) async -> Bool {
        if !locked {
            locked = true
            return true
        }
        if policy == .reject {
            return false
        }

        let id = UUID()
        let timeoutTask = Task {
            let now = ContinuousClock.now
            if deadline > now {
                try? await Task.sleep(for: deadline - now)
            }
            self.cancelWaiter(id: id)
        }

        let granted = await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                if Task.isCancelled || ContinuousClock.now >= deadline {
                    cont.resume(returning: false)
                    return
                }
                if !locked {
                    locked = true
                    cont.resume(returning: true)
                    return
                }
                waiters.append(Waiter(id: id, continuation: cont))
            }
        } onCancel: {
            Task { await self.cancelWaiter(id: id) }
        }

        timeoutTask.cancel()
        return granted
    }

    public func release() {
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            // locked 保持 true 直接移交给下一个排队请求
            next.continuation.resume(returning: true)
            return
        }
        locked = false
    }

    private func cancelWaiter(id: UUID) {
        if let idx = waiters.firstIndex(where: { $0.id == id }) {
            let waiter = waiters.remove(at: idx)
            waiter.continuation.resume(returning: false)
        }
    }
}

/// 纯函数内核之上的执行状态机：
/// 权限/锁屏预检 → 轮询截屏识图 → 连续稳定帧确认 → 点击 → 可选后置验收 + 失败重试。
public final class ActionEngine: @unchecked Sendable {
    public let gate: SerialExecutionGate
    private let screen: ScreenProvider
    private let input: InputInjector

    public init(screen: ScreenProvider, input: InputInjector, gate: SerialExecutionGate = SerialExecutionGate()) {
        self.screen = screen
        self.input = input
        self.gate = gate
    }

    // MARK: - 仅识图（不点击）

    public func locate(
        request: LocateRequest,
        spec: AnchorSpec,
        requestId: String,
        onFailureDump: FailureDumpHandler? = nil
    ) async -> ActionResponse {
        let start = ContinuousClock.now
        let timeoutMs = max(100, min(120_000, request.timeoutMs ?? 8_000))
        let intervalMs = max(30, min(2_000, request.intervalMs ?? 150))
        let stableFrames = max(1, min(10, request.stableFrames ?? 1))
        let maxJitterPt = max(0.5, request.maxJitterPt ?? 3.0)
        let deadline = start.advanced(by: .milliseconds(timeoutMs))

        if let preflightFailure = preflightCheck(
            requireAccessibility: false, requestId: requestId, specName: spec.name, start: start
        ) {
            return preflightFailure
        }

        let acquired = await gate.acquire(policy: request.busyPolicy ?? .queue, deadline: deadline)
        guard acquired else {
            let status: ActionStatus = Task.isCancelled ? .cancelled : ((request.busyPolicy ?? .queue) == .reject ? .busy : .timeout)
            return makeErrorResponse(
                status: status, requestId: requestId, specName: spec.name, start: start, attempts: 0,
                error: status == .busy ? "服务正在执行其他任务" : (status == .cancelled ? "请求已取消" : "排队等待执行权超时")
            )
        }
        defer { Task { await gate.release() } }

        let search = await waitForStableMatch(
            spec: spec, deadline: deadline, intervalMs: intervalMs,
            stableFrames: stableFrames, maxJitterPt: maxJitterPt
        )

        switch search {
        case .matched(let snapshot, let match, let pollCount):
            let cal = CalibratedScales(anchor: match.calibratedAnchorScale, target: match.calibratedSecondaryScale)
            return ActionResponse(
                ok: true,
                status: .succeeded,
                requestId: requestId,
                spec: spec.name,
                elapsedMs: elapsedMillis(since: start),
                attempts: pollCount,
                match: MatchSummary(displayId: snapshot.displayID, match: match),
                calibratedScales: cal.hasAny ? cal : nil,
                diagnostic: "定位成功(\(pollCount)帧)"
            )

        case .failed(let status, let error, let lastFrame, let lastDisplayId, let diagnostic, let pollCount):
            var dumpPath: String? = nil
            if let onFailureDump {
                dumpPath = await onFailureDump(FailureContext(
                    requestId: requestId, specName: spec.name, status: status, error: error,
                    frame: lastFrame, displayID: lastDisplayId, diagnostic: diagnostic
                ))
            }
            return ActionResponse(
                ok: false,
                status: status,
                requestId: requestId,
                spec: spec.name,
                elapsedMs: elapsedMillis(since: start),
                attempts: pollCount,
                diagnostic: diagnostic,
                error: error,
                failureDumpPath: dumpPath
            )
        }
    }

    // MARK: - 识图 + 点击 + 可选后置验收 + 重试

    public func act(
        request: ActRequest,
        spec: AnchorSpec,
        requestId: String,
        templateResolver: TemplateResolver? = nil,
        onProgress: (@Sendable (String) -> Void)? = nil,
        onFailureDump: FailureDumpHandler? = nil
    ) async -> ActionResponse {
        let start = ContinuousClock.now
        let effectivePostVerify = request.postVerify ?? spec.postVerify
        let intervalMs = max(30, min(2_000, request.intervalMs ?? 150))
        let stableFrames = max(1, min(10, request.stableFrames ?? 2))
        let maxJitterPt = max(0.5, request.maxJitterPt ?? 3.0)
        let clickCount = max(1, min(3, request.clickCount ?? 1))
        let holdMs = max(10, min(500, request.holdMs ?? 45))
        let restoreCursor = request.restoreCursor ?? true
        let maxActRetries = max(0, min(10, request.maxActRetries ?? effectivePostVerify?.maxRetries ?? 2))
        let retryDelayMs = max(0, min(10_000, effectivePostVerify?.retryDelayMs ?? 300))
        let perRoundBudget = (effectivePostVerify?.delayMs ?? 300)
            + (effectivePostVerify?.timeoutMs ?? 2_000)
            + retryDelayMs
            + 2_500
        let defaultTimeoutMs = effectivePostVerify != nil
            ? max(15_000, (maxActRetries + 1) * perRoundBudget)
            : 15_000
        let timeoutMs = max(100, min(120_000, request.timeoutMs ?? defaultTimeoutMs))
        let deadline = start.advanced(by: .milliseconds(timeoutMs))

        if let preflightFailure = preflightCheck(
            requireAccessibility: true, requestId: requestId, specName: spec.name, start: start
        ) {
            return preflightFailure
        }

        // 若配置了 successTemplate / disappearTemplate，优先使用规则内预加载模板，否则按路径解析
        var resolvedSuccessTemplate: TemplateImage? = nil
        var resolvedDisappearTemplate: TemplateImage? = nil
        if let pv = effectivePostVerify {
            if pv.kind == .successTemplate {
                if let preloaded = pv.loadedTemplate {
                    resolvedSuccessTemplate = preloaded
                } else {
                    guard let tplPath = pv.template, !tplPath.isEmpty else {
                        return makeErrorResponse(
                            status: .invalidRequest, requestId: requestId, specName: spec.name, start: start, attempts: 0,
                            error: "postVerify.kind == successTemplate 时必须提供 template 路径"
                        )
                    }
                    do {
                        if let templateResolver {
                            resolvedSuccessTemplate = try templateResolver(tplPath, pv.templateScale ?? 1.0)
                        } else {
                            resolvedSuccessTemplate = try TemplateImage.loadPNG(at: tplPath, scale: pv.templateScale ?? 1.0)
                        }
                    } catch {
                        return makeErrorResponse(
                            status: .invalidRequest, requestId: requestId, specName: spec.name, start: start, attempts: 0,
                            error: "后置验收模板载入失败: \(error)"
                        )
                    }
                }
            }

            if let preloadedDisappear = pv.loadedDisappearTemplate {
                resolvedDisappearTemplate = preloadedDisappear
            } else if let dPath = pv.disappearTemplate, !dPath.isEmpty {
                do {
                    if let templateResolver {
                        resolvedDisappearTemplate = try templateResolver(dPath, pv.disappearTemplateScale ?? 1.0)
                    } else {
                        resolvedDisappearTemplate = try TemplateImage.loadPNG(at: dPath, scale: pv.disappearTemplateScale ?? 1.0)
                    }
                } catch {
                    return makeErrorResponse(
                        status: .invalidRequest, requestId: requestId, specName: spec.name, start: start, attempts: 0,
                        error: "消失判定模板载入失败: \(error)"
                    )
                }
            }
        }

        let acquired = await gate.acquire(policy: request.busyPolicy ?? .queue, deadline: deadline)
        guard acquired else {
            let status: ActionStatus = Task.isCancelled ? .cancelled : ((request.busyPolicy ?? .queue) == .reject ? .busy : .timeout)
            return makeErrorResponse(
                status: status, requestId: requestId, specName: spec.name, start: start, attempts: 0,
                error: status == .busy ? "服务正在执行其他任务" : (status == .cancelled ? "请求已取消" : "排队等待执行权超时")
            )
        }
        defer { Task { await gate.release() } }

        var lastFrame: ScreenFrame? = nil
        var lastDisplayID: UInt32? = nil
        var lastDiagnostic: String? = nil
        var lastError = "未完成执行"
        var lastStatus: ActionStatus = .timeout
        var actAttempts = 0

        for round in 0...maxActRetries {
            if Task.isCancelled {
                return makeErrorResponse(
                    status: .cancelled, requestId: requestId, specName: spec.name,
                    start: start, attempts: actAttempts, error: "请求已取消"
                )
            }
            if ContinuousClock.now >= deadline {
                break
            }

            if screen.isScreenLocked() {
                return makeErrorResponse(
                    status: .screenLocked, requestId: requestId, specName: spec.name,
                    start: start, attempts: actAttempts, error: "屏幕处于锁定或息屏状态"
                )
            }

            let search = await waitForStableMatch(
                spec: spec, deadline: deadline, intervalMs: intervalMs,
                stableFrames: stableFrames, maxJitterPt: maxJitterPt
            )

            switch search {
            case .failed(let st, let err, let frame, let did, let diag, _):
                lastStatus = st
                lastError = err
                lastFrame = frame ?? lastFrame
                lastDisplayID = did ?? lastDisplayID
                lastDiagnostic = diag ?? lastDiagnostic
                // 若在搜索阶段已超时/取消/锁屏，不再进入下一轮点击重试
                if st == .timeout || st == .cancelled || st == .screenLocked || st == .permissionDenied {
                    var dumpPath: String? = nil
                    if st != .cancelled, let onFailureDump {
                        dumpPath = await onFailureDump(FailureContext(
                            requestId: requestId, specName: spec.name, status: st, error: err,
                            frame: lastFrame, displayID: lastDisplayID, diagnostic: lastDiagnostic
                        ))
                    }
                    return ActionResponse(
                        ok: false, status: st, requestId: requestId, spec: spec.name,
                        elapsedMs: elapsedMillis(since: start), attempts: actAttempts,
                        diagnostic: lastDiagnostic, error: err, failureDumpPath: dumpPath
                    )
                }
                continue

            case .matched(let snapshot, let match, _):
                lastFrame = snapshot.frame
                lastDisplayID = snapshot.displayID
                actAttempts += 1

                do {
                    try await input.click(
                        at: match.targetPoint,
                        clickCount: clickCount,
                        holdMs: holdMs,
                        restoreCursor: restoreCursor
                    )
                } catch {
                    lastStatus = .failed
                    lastError = "事件注入失败: \(error)"
                    break
                }

                guard let postVerify = effectivePostVerify else {
                    let cal = CalibratedScales(anchor: match.calibratedAnchorScale, target: match.calibratedSecondaryScale)
                    return ActionResponse(
                        ok: true,
                        status: .succeeded,
                        requestId: requestId,
                        spec: spec.name,
                        elapsedMs: elapsedMillis(since: start),
                        attempts: actAttempts,
                        match: MatchSummary(displayId: snapshot.displayID, match: match),
                        calibratedScales: cal.hasAny ? cal : nil,
                        diagnostic: "点击完成(第\(actAttempts)次尝试)"
                    )
                }

                let verifyResult = await runPostVerify(
                    config: postVerify,
                    spec: spec,
                    preClickSnapshot: snapshot,
                    preMatch: match,
                    successTemplate: resolvedSuccessTemplate,
                    disappearTemplate: resolvedDisappearTemplate,
                    overallDeadline: deadline
                )

                switch verifyResult {
                case .passed(let score, let detail, let calibratedSuccessScale):
                    let finalDiag = actAttempts > 1 ? "第\(actAttempts)次点击后验收通过: \(detail)" : detail
                    let cal = CalibratedScales(
                        anchor: match.calibratedAnchorScale,
                        target: match.calibratedSecondaryScale,
                        success: calibratedSuccessScale
                    )
                    return ActionResponse(
                        ok: true,
                        status: .succeeded,
                        requestId: requestId,
                        spec: spec.name,
                        elapsedMs: elapsedMillis(since: start),
                        attempts: actAttempts,
                        match: MatchSummary(displayId: snapshot.displayID, match: match),
                        postVerifyScore: score,
                        calibratedScales: cal.hasAny ? cal : nil,
                        diagnostic: finalDiag
                    )
                case .cancelled:
                    return makeErrorResponse(
                        status: .cancelled, requestId: requestId, specName: spec.name,
                        start: start, attempts: actAttempts, error: "后置验收期间请求已取消"
                    )
                case .failed(let reason, let frameAfter, let displayAfter):
                    lastStatus = ContinuousClock.now >= deadline ? .timeout : .failed
                    lastError = "第\(round + 1)次点击后置验收未通过: \(reason)"
                    lastDiagnostic = reason
                    if let frameAfter {
                        lastFrame = frameAfter
                        lastDisplayID = displayAfter
                    }
                    if round < maxActRetries, !Task.isCancelled, ContinuousClock.now < deadline {
                        onProgress?("第 \(round + 1) 次点击验收未通过（\(reason)），等待 \(retryDelayMs)ms 后重新定位并第 \(round + 2) 次点击...")
                        if retryDelayMs > 0 {
                            let remain = deadline - ContinuousClock.now
                            if remain > .zero {
                                try? await Task.sleep(for: min(Duration.milliseconds(retryDelayMs), remain))
                            }
                        }
                    }
                }
            }
        }

        if Task.isCancelled {
            return makeErrorResponse(
                status: .cancelled, requestId: requestId, specName: spec.name,
                start: start, attempts: actAttempts, error: "请求已取消"
            )
        }

        var dumpPath: String? = nil
        if let onFailureDump {
            dumpPath = await onFailureDump(FailureContext(
                requestId: requestId, specName: spec.name, status: lastStatus, error: lastError,
                frame: lastFrame, displayID: lastDisplayID, diagnostic: lastDiagnostic
            ))
        }
        return ActionResponse(
            ok: false,
            status: lastStatus,
            requestId: requestId,
            spec: spec.name,
            elapsedMs: elapsedMillis(since: start),
            attempts: actAttempts,
            diagnostic: lastDiagnostic,
            error: lastError,
            failureDumpPath: dumpPath
        )
    }

    // MARK: - 内部状态机环节

    private func preflightCheck(
        requireAccessibility: Bool,
        requestId: String,
        specName: String,
        start: ContinuousClock.Instant
    ) -> ActionResponse? {
        if !screen.hasScreenCapturePermission() {
            return makeErrorResponse(
                status: .permissionDenied, requestId: requestId, specName: specName,
                start: start, attempts: 0, error: "缺少「屏幕录制」权限，请在系统设置中授权后重试"
            )
        }
        if requireAccessibility && !input.hasAccessibilityPermission() {
            return makeErrorResponse(
                status: .permissionDenied, requestId: requestId, specName: specName,
                start: start, attempts: 0, error: "缺少「辅助功能」权限，请在系统设置中授权后重试"
            )
        }
        if screen.isScreenLocked() {
            return makeErrorResponse(
                status: .screenLocked, requestId: requestId, specName: specName,
                start: start, attempts: 0, error: "屏幕处于锁定或息屏状态"
            )
        }
        return nil
    }

    private enum SearchOutcome {
        case matched(DisplaySnapshot, AnchorMatch, Int)
        case failed(ActionStatus, String, ScreenFrame?, UInt32?, String?, Int)
    }

    private func waitForStableMatch(
        spec: AnchorSpec,
        deadline: ContinuousClock.Instant,
        intervalMs: Int,
        stableFrames: Int,
        maxJitterPt: Double
    ) async -> SearchOutcome {
        var streak = 0
        var prevDisplayID: UInt32? = nil
        var prevPoint: CGPoint? = nil
        var polls = 0

        var lastFrame: ScreenFrame? = nil
        var lastDisplayID: UInt32? = nil
        var lastDiag: String? = nil

        while true {
            if Task.isCancelled {
                return .failed(.cancelled, "请求已取消", lastFrame, lastDisplayID, lastDiag, polls)
            }
            if screen.isScreenLocked() {
                return .failed(.screenLocked, "屏幕处于锁定或息屏状态", lastFrame, lastDisplayID, lastDiag, polls)
            }

            polls += 1
            let snapshots: [DisplaySnapshot]
            do {
                snapshots = try await screen.captureAllDisplays()
            } catch {
                return .failed(.failed, "截屏失败: \(error)", lastFrame, lastDisplayID, lastDiag, polls)
            }

            if snapshots.isEmpty {
                lastDiag = "未检测到任何可用显示器"
                streak = 0
            } else {
                // 按 displayID 升序评估所有显示器，选出综合得分最高的显示器（而非命中首个即停）
                let ordered = snapshots.sorted { $0.displayID < $1.displayID }
                var hitSnapshot: DisplaySnapshot? = nil
                var hitMatch: AnchorMatch? = nil
                var bestHitScore = -Double.infinity
                var diags: [String] = []

                for snap in ordered {
                    let outcome = AnchorLocator.locate(in: snap.frame, spec: spec)
                    if let match = outcome.match {
                        let hitScore = match.secondaryScore ?? match.anchorScore ?? 0
                        if hitSnapshot == nil || hitScore > bestHitScore + 1e-6 {
                            hitSnapshot = snap
                            hitMatch = match
                            bestHitScore = hitScore
                        }
                    } else {
                        diags.append("[display=\(snap.displayID)] \(outcome.describe())")
                    }
                }

                lastFrame = ordered.first?.frame
                lastDisplayID = ordered.first?.displayID
                lastDiag = diags.isEmpty ? nil : diags.joined(separator: " ; ")

                if let snap = hitSnapshot, let match = hitMatch {
                    lastFrame = snap.frame
                    lastDisplayID = snap.displayID
                    lastDiag = nil

                    if let pID = prevDisplayID, let pPt = prevPoint, pID == snap.displayID {
                        let jitter = hypot(match.targetPoint.x - pPt.x, match.targetPoint.y - pPt.y)
                        if jitter <= maxJitterPt {
                            streak += 1
                        } else {
                            streak = 1
                        }
                    } else {
                        streak = 1
                    }
                    prevDisplayID = snap.displayID
                    prevPoint = match.targetPoint

                    if streak >= stableFrames {
                        return .matched(snap, match, polls)
                    }
                } else {
                    streak = 0
                    prevDisplayID = nil
                    prevPoint = nil
                }
            }

            let now = ContinuousClock.now
            if now >= deadline {
                return .failed(.timeout, "在超时时间内未找到稳定匹配的目标", lastFrame, lastDisplayID, lastDiag, polls)
            }
            let remaining = deadline - now
            let step = Duration.milliseconds(intervalMs)
            try? await Task.sleep(for: remaining < step ? remaining : step)
        }
    }

    private enum PostVerifyOutcome {
        case passed(Double?, String, Double?)
        case failed(String, ScreenFrame?, UInt32?)
        case cancelled
    }

    private func runPostVerify(
        config: PostVerifyConfig,
        spec: AnchorSpec,
        preClickSnapshot: DisplaySnapshot,
        preMatch: AnchorMatch,
        successTemplate: TemplateImage?,
        disappearTemplate: TemplateImage?,
        overallDeadline: ContinuousClock.Instant
    ) async -> PostVerifyOutcome {
        let delayMs = max(0, min(10_000, config.delayMs ?? 120))
        let verifyTimeoutMs = max(100, min(30_000, config.timeoutMs ?? 2_000))
        let intervalMs = max(30, min(2_000, config.intervalMs ?? 80))

        // 预先在点击前帧坐标系中计算各验收子区域，供局部高速截屏与 OR 组合判断复用
        let preFrame = preClickSnapshot.frame
        let preScale = preFrame.scale
        let effScale = preMatch.effectiveScale
        let preFrameBounds = CGRect(x: 0, y: 0, width: preFrame.width, height: preFrame.height)

        let successROI: CGRect
        if let r = config.roi {
            successROI = CGRect(
                x: preMatch.anchor.bbox.minX + r.fromLeft * effScale,
                y: preMatch.anchor.bbox.minY + r.fromTop * effScale,
                width: r.width * effScale,
                height: r.height * effScale
            )
        } else {
            let cx = (preMatch.targetPoint.x - preFrame.origin.x) * preScale
            let cy = (preMatch.targetPoint.y - preFrame.origin.y) * preScale
            let rw = 200.0 * preScale
            let rh = 120.0 * preScale
            successROI = CGRect(x: cx - rw / 2, y: cy - rh / 2, width: rw, height: rh)
        }

        let checkTargetDisappear = (config.alsoPassIfTargetDisappeared == true) && (config.kind != .targetDisappeared)
        var targetDisappearROI: CGRect? = nil
        if checkTargetDisappear {
            var r = preMatch.targetRect.insetBy(dx: -24.0 * preScale, dy: -24.0 * preScale)
            if let sec = spec.secondary {
                let secRoi = CGRect(
                    x: preMatch.anchor.bbox.minX + sec.roi.fromLeft * effScale,
                    y: preMatch.anchor.bbox.minY + sec.roi.fromTop * effScale,
                    width: sec.roi.width * effScale,
                    height: sec.roi.height * effScale
                )
                r = r.union(secRoi)
            } else {
                r = r.union(preMatch.anchor.bbox.insetBy(dx: -24.0 * preScale, dy: -24.0 * preScale))
            }
            targetDisappearROI = r
        }

        var customDisappearROI: CGRect? = nil
        var effectiveDisappearTplScale = disappearTemplate?.scale ?? 1.0
        let dMinScore = config.disappearMinScore ?? 0.68
        let dAllowInvert = config.disappearAllowInvert ?? false
        if let dTpl = disappearTemplate {
            let roiRect: CGRect
            if let r = config.disappearRoi ?? config.roi ?? spec.secondary?.roi {
                roiRect = CGRect(
                    x: preMatch.anchor.bbox.minX + r.fromLeft * effScale,
                    y: preMatch.anchor.bbox.minY + r.fromTop * effScale,
                    width: r.width * effScale,
                    height: r.height * effScale
                )
            } else {
                let cx = (preMatch.targetPoint.x - preFrame.origin.x) * preScale
                let cy = (preMatch.targetPoint.y - preFrame.origin.y) * preScale
                let rw = 240.0 * preScale
                let rh = 160.0 * preScale
                roiRect = CGRect(x: cx - rw / 2, y: cy - rh / 2, width: rw, height: rh)
            }
            customDisappearROI = roiRect

            // 复用点击前截图做一次零成本 @1x/@2x 倍率校准，防止缩放错配误判为“已消失”
            let clippedPre = roiRect.intersection(preFrameBounds)
            if !clippedPre.isNull, !clippedPre.isEmpty {
                let firstHit = TemplateMatcher.match(
                    template: dTpl, in: preFrame, roi: clippedPre,
                    baseScale: effScale / dTpl.scale,
                    scaleFactors: TemplateMatcher.defaultROIScales,
                    allowInvert: dAllowInvert
                )
                if (firstHit?.score ?? 0) < dMinScore {
                    let altScale: Double = dTpl.scale >= 1.5 ? 1.0 : 2.0
                    if let altHit = TemplateMatcher.match(
                        template: dTpl, in: preFrame, roi: clippedPre,
                        baseScale: effScale / altScale,
                        scaleFactors: TemplateMatcher.defaultROIScales,
                        allowInvert: dAllowInvert
                    ), altHit.score >= dMinScore {
                        effectiveDisappearTplScale = altScale
                    }
                }
            }
        }

        var unionRegionPx: CGRect? = nil
        if config.kind == .successTemplate {
            var u = successROI
            if let t = targetDisappearROI { u = u.union(t) }
            if let c = customDisappearROI { u = u.union(c) }
            let padded = u.insetBy(dx: -24.0 * preScale, dy: -24.0 * preScale).intersection(preFrameBounds)
            if !padded.isNull, !padded.isEmpty, padded.width >= 32, padded.height >= 32 {
                unionRegionPx = padded
            }
        }

        if delayMs > 0 {
            let now = ContinuousClock.now
            if now >= overallDeadline {
                return .failed("无剩余超时窗口执行后置验收", nil, nil)
            }
            let wait = min(Duration.milliseconds(delayMs), overallDeadline - now)
            try? await Task.sleep(for: wait)
        }

        let verifyDeadline = min(overallDeadline, ContinuousClock.now.advanced(by: .milliseconds(verifyTimeoutMs)))
        var lastDetail = "后置验收条件未满足"
        var lastFrame: ScreenFrame? = nil
        var lastDisplayID: UInt32? = nil
        var targetGoneStreak = 0
        var customGoneStreak = 0

        func toLocalROI(_ fullRect: CGRect, in captured: ScreenFrame) -> CGRect {
            let ox = (captured.origin.x - preFrame.origin.x) * captured.scale
            let oy = (captured.origin.y - preFrame.origin.y) * captured.scale
            let bounds = CGRect(x: 0, y: 0, width: captured.width, height: captured.height)
            return fullRect.offsetBy(dx: -ox, dy: -oy).intersection(bounds)
        }

        while true {
            if Task.isCancelled { return .cancelled }

            let ordered: [DisplaySnapshot]
            let primary: DisplaySnapshot?
            do {
                switch config.kind {
                case .successTemplate:
                    if let regSnap = try await screen.captureRegion(displayID: preClickSnapshot.displayID, regionPx: unionRegionPx) {
                        ordered = [regSnap]
                        primary = regSnap
                    } else {
                        ordered = []
                        primary = nil
                    }
                case .pixelChange:
                    if let fullSingle = try await screen.captureRegion(displayID: preClickSnapshot.displayID, regionPx: nil) {
                        ordered = [fullSingle]
                        primary = fullSingle
                    } else {
                        ordered = []
                        primary = nil
                    }
                case .targetDisappeared:
                    let all = try await screen.captureAllDisplays().sorted { $0.displayID < $1.displayID }
                    ordered = all
                    primary = all.first(where: { $0.displayID == preClickSnapshot.displayID }) ?? all.first
                }
            } catch {
                return .failed("验收阶段截屏失败: \(error)", lastFrame, lastDisplayID)
            }

            if let primary {
                lastFrame = primary.frame
                lastDisplayID = primary.displayID
                var diagnostics: [String] = []

                switch config.kind {
                case .pixelChange:
                    let regionPt = max(12.0, config.regionSize ?? 48.0)
                    let minDiffRatio = max(0.005, min(1.0, config.minDiffRatio ?? 0.04))
                    let diffPerPixel = max(4, min(255, config.diffPerPixel ?? 18))
                    let ratio = Self.measurePixelDiffRatio(
                        before: preFrame,
                        after: primary.frame,
                        centerGlobalPt: preMatch.targetPoint,
                        regionPt: regionPt,
                        diffPerPixel: diffPerPixel
                    )
                    let msg = String(format: "pixelChange=%.3f (阈值 %.3f)", ratio, minDiffRatio)
                    diagnostics.append(msg)
                    if ratio >= minDiffRatio {
                        return .passed(ratio, msg, nil)
                    }

                case .targetDisappeared:
                    var stillExists = false
                    for snap in ordered {
                        if AnchorLocator.locate(in: snap.frame, spec: spec).isHit {
                            stillExists = true
                            lastFrame = snap.frame
                            lastDisplayID = snap.displayID
                            break
                        }
                    }
                    let msg = stillExists ? "目标仍存在于画面中" : "目标已消失(targetDisappeared)"
                    diagnostics.append(msg)
                    if !stillExists {
                        return .passed(1.0, msg, nil)
                    }

                case .successTemplate:
                    guard let tpl = successTemplate else {
                        return .failed("缺少后置验收模板", lastFrame, lastDisplayID)
                    }
                    let minScore = config.minScore ?? 0.72
                    let allowInvert = config.allowInvert ?? false
                    let localROI = toLocalROI(successROI, in: primary.frame)

                    var matched = TemplateMatcher.match(
                        template: tpl,
                        in: primary.frame,
                        roi: localROI,
                        baseScale: effScale / tpl.scale,
                        scaleFactors: TemplateMatcher.defaultROIScales,
                        allowInvert: allowInvert
                    )
                    var calibratedSuccessScale: Double? = nil
                    if matched == nil || matched!.score < minScore {
                        let altTplScale: Double = tpl.scale >= 1.5 ? 1.0 : 2.0
                        if let altMatched = TemplateMatcher.match(
                            template: tpl,
                            in: primary.frame,
                            roi: localROI,
                            baseScale: effScale / altTplScale,
                            scaleFactors: TemplateMatcher.defaultROIScales,
                            allowInvert: allowInvert
                        ),
                           altMatched.score >= minScore,
                           matched == nil || altMatched.score > matched!.score + 0.05 {
                            matched = altMatched
                            calibratedSuccessScale = altTplScale
                        }
                    }
                    let score = matched?.score ?? 0.0
                    let msg = String(format: "successTemplate=%.2f (阈值 %.2f)", score, minScore)
                    diagnostics.append(msg)
                    if score >= minScore {
                        return .passed(score, msg, calibratedSuccessScale)
                    }
                }

                // 组合兜底条件 A：原目标（图 2 / 锚点）消失也算成功（连续 2 帧消失或超时前最后一帧消失）
                if let tROI = targetDisappearROI {
                    let targetTpl: TemplateImage? = (spec.secondary?.kind == .template ? spec.secondary?.loadedTemplate : nil)
                        ?? (spec.anchorMode == .template ? spec.loadedAnchorTemplate : nil)
                    if let targetTpl {
                        let tEffScale = (spec.secondary?.kind == .template ? preMatch.calibratedSecondaryScale : preMatch.calibratedAnchorScale)
                            ?? targetTpl.scale
                        let tAllowInvert = spec.secondary?.allowInvert ?? spec.anchorAllowInvert ?? false
                        let cutoff = max(0.45, (spec.secondary?.minScore ?? spec.anchorMinScore ?? 0.72) - 0.14)
                        let localT = toLocalROI(tROI, in: primary.frame)
                        let hit = TemplateMatcher.match(
                            template: targetTpl,
                            in: primary.frame,
                            roi: localT,
                            baseScale: effScale / tEffScale,
                            scaleFactors: TemplateMatcher.defaultROIScales,
                            allowInvert: tAllowInvert
                        )
                        let sc = hit?.score ?? 0.0
                        if sc < cutoff {
                            targetGoneStreak += 1
                        } else {
                            targetGoneStreak = 0
                        }
                        diagnostics.append(String(format: "图2消失=%.2f(<%.2f)", sc, cutoff))
                        if targetGoneStreak >= 2 || (targetGoneStreak >= 1 && ContinuousClock.now >= verifyDeadline) {
                            let msg = String(format: "组合验收通过：原目标图 2 已消失(score=%.2f<%.2f)", sc, cutoff)
                            return .passed(max(0.0, 1.0 - sc), msg, nil)
                        }
                    } else {
                        let stillExists = AnchorLocator.locate(in: primary.frame, spec: spec).isHit
                        if !stillExists {
                            targetGoneStreak += 1
                        } else {
                            targetGoneStreak = 0
                        }
                        diagnostics.append(stillExists ? "图2仍存在" : "图2已消失")
                        if targetGoneStreak >= 2 || (targetGoneStreak >= 1 && ContinuousClock.now >= verifyDeadline) {
                            return .passed(1.0, "组合验收通过：原目标已消失", nil)
                        }
                    }
                }

                // 组合兜底条件 B：指定某张自定义图消失也算成功
                if let dTpl = disappearTemplate, let cROI = customDisappearROI {
                    let dCutoff = max(0.45, dMinScore - 0.10)
                    let localC = toLocalROI(cROI, in: primary.frame)
                    let hit = TemplateMatcher.match(
                        template: dTpl,
                        in: primary.frame,
                        roi: localC,
                        baseScale: effScale / effectiveDisappearTplScale,
                        scaleFactors: TemplateMatcher.defaultROIScales,
                        allowInvert: dAllowInvert
                    )
                    let sc = hit?.score ?? 0.0
                    if sc < dCutoff {
                        customGoneStreak += 1
                    } else {
                        customGoneStreak = 0
                    }
                    diagnostics.append(String(format: "指定图=%.2f(<%.2f)", sc, dCutoff))
                    if customGoneStreak >= 2 || (customGoneStreak >= 1 && ContinuousClock.now >= verifyDeadline) {
                        let msg = String(format: "组合验收通过：指定图已消失(score=%.2f<%.2f)", sc, dCutoff)
                        return .passed(max(0.0, 1.0 - sc), msg, nil)
                    }
                }

                lastDetail = diagnostics.joined(separator: " | ")
            }

            let now = ContinuousClock.now
            if now >= verifyDeadline {
                return .failed(lastDetail, lastFrame, lastDisplayID)
            }
            let remaining = verifyDeadline - now
            let step = Duration.milliseconds(intervalMs)
            try? await Task.sleep(for: remaining < step ? remaining : step)
        }
    }

    static func measurePixelDiffRatio(
        before: ScreenFrame,
        after: ScreenFrame,
        centerGlobalPt: CGPoint,
        regionPt: Double,
        diffPerPixel: Int
    ) -> Double {
        guard before.width == after.width, before.height == after.height,
              before.width > 0, before.height > 0 else {
            return 1.0
        }
        let cx = (centerGlobalPt.x - after.origin.x) * after.scale
        let cy = (centerGlobalPt.y - after.origin.y) * after.scale
        let halfPx = (regionPt * after.scale) / 2.0

        let x0 = max(0, Int((cx - halfPx).rounded(.down)))
        let y0 = max(0, Int((cy - halfPx).rounded(.down)))
        let x1 = min(after.width, Int((cx + halfPx).rounded(.up)))
        let y1 = min(after.height, Int((cy + halfPx).rounded(.up)))
        guard x1 > x0, y1 > y0 else { return 0 }

        var changed = 0
        var total = 0
        let w = after.width
        before.pixels.withUnsafeBufferPointer { bPtr in
            after.pixels.withUnsafeBufferPointer { aPtr in
                for y in y0..<y1 {
                    let row = y * w
                    for x in x0..<x1 {
                        let i = (row + x) * 4
                        let dr = abs(Int(aPtr[i]) - Int(bPtr[i]))
                        let dg = abs(Int(aPtr[i + 1]) - Int(bPtr[i + 1]))
                        let db = abs(Int(aPtr[i + 2]) - Int(bPtr[i + 2]))
                        if max(dr, max(dg, db)) >= diffPerPixel {
                            changed += 1
                        }
                        total += 1
                    }
                }
            }
        }
        return total > 0 ? Double(changed) / Double(total) : 0
    }

    private func makeErrorResponse(
        status: ActionStatus,
        requestId: String,
        specName: String,
        start: ContinuousClock.Instant,
        attempts: Int,
        error: String
    ) -> ActionResponse {
        ActionResponse(
            ok: false,
            status: status,
            requestId: requestId,
            spec: specName,
            elapsedMs: elapsedMillis(since: start),
            attempts: attempts,
            error: error
        )
    }

    private func elapsedMillis(since start: ContinuousClock.Instant) -> Int {
        let d = ContinuousClock.now - start
        let secs = Double(d.components.seconds) * 1000.0
        let attos = Double(d.components.attoseconds) / 1e15
        return max(0, Int((secs + attos).rounded()))
    }
}
