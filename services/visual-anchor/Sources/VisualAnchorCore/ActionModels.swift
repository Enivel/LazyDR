import Foundation
import CoreGraphics

// MARK: - 平台能力抽象协议（让执行状态机可 100% 离线单测）

public struct DisplaySnapshot: Sendable {
    public let displayID: UInt32
    public let frame: ScreenFrame

    public init(displayID: UInt32, frame: ScreenFrame) {
        self.displayID = displayID
        self.frame = frame
    }
}

public protocol ScreenProvider: Sendable {
    func hasScreenCapturePermission() -> Bool
    func isScreenLocked() -> Bool
    func captureAllDisplays() async throws -> [DisplaySnapshot]
    func captureRegion(displayID: UInt32, regionPx: CGRect?) async throws -> DisplaySnapshot?
}

public extension ScreenProvider {
    func captureRegion(displayID: UInt32, regionPx: CGRect?) async throws -> DisplaySnapshot? {
        let snapshots = try await captureAllDisplays()
        guard let target = snapshots.first(where: { $0.displayID == displayID }) ?? snapshots.first else {
            return nil
        }
        guard let regionPx else {
            return target
        }
        let bounds = CGRect(x: 0, y: 0, width: target.frame.width, height: target.frame.height)
        let clipped = regionPx.intersection(bounds)
        guard !clipped.isNull, !clipped.isEmpty,
              let cropped = target.frame.cropped(to: clipped) else {
            return target
        }
        return DisplaySnapshot(displayID: target.displayID, frame: cropped.frame)
    }
}

public protocol InputInjector: Sendable {
    func hasAccessibilityPermission() -> Bool
    func click(at point: CGPoint, clickCount: Int, holdMs: Int, restoreCursor: Bool) async throws
}

public struct FailureContext: Sendable {
    public let requestId: String
    public let specName: String
    public let status: ActionStatus
    public let error: String
    public let frame: ScreenFrame?
    public let displayID: UInt32?
    public let diagnostic: String?

    public init(requestId: String, specName: String, status: ActionStatus, error: String,
                frame: ScreenFrame?, displayID: UInt32?, diagnostic: String?) {
        self.requestId = requestId
        self.specName = specName
        self.status = status
        self.error = error
        self.frame = frame
        self.displayID = displayID
        self.diagnostic = diagnostic
    }
}

public typealias FailureDumpHandler = @Sendable (FailureContext) async -> String?
public typealias TemplateResolver = @Sendable (_ path: String, _ scale: Double) throws -> TemplateImage

// MARK: - 请求与响应契约

public enum BusyPolicy: String, Codable, Sendable {
    /// 排队等待上一个请求执行完成（受各自 timeoutMs 约束）
    case queue
    /// 当前忙时立即拒绝（返回 busy / 429）
    case reject
}

public struct PostVerifyConfig: Codable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case pixelChange
        case targetDisappeared
        case successTemplate
    }

    public var kind: Kind
    /// 点击后等待 UI 响应的起始延迟（毫秒，默认 300）
    public var delayMs: Int?
    /// 单轮验收最长等待窗口（毫秒，默认 2000）
    public var timeoutMs: Int?
    /// 验收轮询间隔（毫秒，默认 200）
    public var intervalMs: Int?
    /// 验收失败后重新定位并再次点击的重试次数（0 表示不重试，默认 2，最大 10）
    public var maxRetries: Int?
    /// 每次重试点击前的等待间隔（毫秒，默认 300）
    public var retryDelayMs: Int?

    // pixelChange 参数
    public var regionSize: Double?
    public var minDiffRatio: Double?
    public var diffPerPixel: Int?

    // successTemplate 参数
    public var template: String?
    public var templateScale: Double?
    public var minScore: Double?
    public var allowInvert: Bool?
    public var roi: ROIRule?

    // 组合兜底条件（满足主验收 OR 以下任意一项即立即判定成功）
    public var alsoPassIfTargetDisappeared: Bool?
    public var disappearTemplate: String?
    public var disappearTemplateScale: Double?
    public var disappearMinScore: Double?
    public var disappearAllowInvert: Bool?
    public var disappearRoi: ROIRule?

    /// 运行时预加载的成功验收模板（由 AnchorSpecLoader 填充，不参与 JSON 编解码）
    public var loadedTemplate: TemplateImage? = nil
    /// 运行时预加载的指定消失判定模板（不参与 JSON 编解码）
    public var loadedDisappearTemplate: TemplateImage? = nil

    private enum CodingKeys: String, CodingKey {
        case kind, delayMs, timeoutMs, intervalMs, maxRetries, retryDelayMs
        case regionSize, minDiffRatio, diffPerPixel
        case template, templateScale, minScore, allowInvert, roi
        case alsoPassIfTargetDisappeared, disappearTemplate, disappearTemplateScale
        case disappearMinScore, disappearAllowInvert, disappearRoi
    }

    public init(
        kind: Kind,
        delayMs: Int? = nil,
        timeoutMs: Int? = nil,
        intervalMs: Int? = nil,
        maxRetries: Int? = nil,
        retryDelayMs: Int? = nil,
        regionSize: Double? = nil,
        minDiffRatio: Double? = nil,
        diffPerPixel: Int? = nil,
        template: String? = nil,
        templateScale: Double? = nil,
        minScore: Double? = nil,
        allowInvert: Bool? = nil,
        roi: ROIRule? = nil,
        alsoPassIfTargetDisappeared: Bool? = nil,
        disappearTemplate: String? = nil,
        disappearTemplateScale: Double? = nil,
        disappearMinScore: Double? = nil,
        disappearAllowInvert: Bool? = nil,
        disappearRoi: ROIRule? = nil,
        loadedTemplate: TemplateImage? = nil,
        loadedDisappearTemplate: TemplateImage? = nil
    ) {
        self.kind = kind
        self.delayMs = delayMs
        self.timeoutMs = timeoutMs
        self.intervalMs = intervalMs
        self.maxRetries = maxRetries
        self.retryDelayMs = retryDelayMs
        self.regionSize = regionSize
        self.minDiffRatio = minDiffRatio
        self.diffPerPixel = diffPerPixel
        self.template = template
        self.templateScale = templateScale
        self.minScore = minScore
        self.allowInvert = allowInvert
        self.roi = roi
        self.alsoPassIfTargetDisappeared = alsoPassIfTargetDisappeared
        self.disappearTemplate = disappearTemplate
        self.disappearTemplateScale = disappearTemplateScale
        self.disappearMinScore = disappearMinScore
        self.disappearAllowInvert = disappearAllowInvert
        self.disappearRoi = disappearRoi
        self.loadedTemplate = loadedTemplate
        self.loadedDisappearTemplate = loadedDisappearTemplate
    }
}

public struct LocateRequest: Codable, Sendable {
    public var spec: String
    public var timeoutMs: Int?
    public var intervalMs: Int?
    public var stableFrames: Int?
    public var maxJitterPt: Double?
    public var busyPolicy: BusyPolicy?

    public init(spec: String, timeoutMs: Int? = nil, intervalMs: Int? = nil,
                stableFrames: Int? = nil, maxJitterPt: Double? = nil,
                busyPolicy: BusyPolicy? = nil) {
        self.spec = spec
        self.timeoutMs = timeoutMs
        self.intervalMs = intervalMs
        self.stableFrames = stableFrames
        self.maxJitterPt = maxJitterPt
        self.busyPolicy = busyPolicy
    }
}

public struct ActRequest: Codable, Sendable {
    public var spec: String
    public var timeoutMs: Int?
    public var intervalMs: Int?
    public var stableFrames: Int?
    public var maxJitterPt: Double?
    public var clickCount: Int?
    public var holdMs: Int?
    public var restoreCursor: Bool?
    public var maxActRetries: Int?
    public var busyPolicy: BusyPolicy?
    public var postVerify: PostVerifyConfig?

    public init(
        spec: String,
        timeoutMs: Int? = nil,
        intervalMs: Int? = nil,
        stableFrames: Int? = nil,
        maxJitterPt: Double? = nil,
        clickCount: Int? = nil,
        holdMs: Int? = nil,
        restoreCursor: Bool? = nil,
        maxActRetries: Int? = nil,
        busyPolicy: BusyPolicy? = nil,
        postVerify: PostVerifyConfig? = nil
    ) {
        self.spec = spec
        self.timeoutMs = timeoutMs
        self.intervalMs = intervalMs
        self.stableFrames = stableFrames
        self.maxJitterPt = maxJitterPt
        self.clickCount = clickCount
        self.holdMs = holdMs
        self.restoreCursor = restoreCursor
        self.maxActRetries = maxActRetries
        self.busyPolicy = busyPolicy
        self.postVerify = postVerify
    }
}

public enum ActionStatus: String, Codable, Sendable {
    case succeeded
    case timeout
    case failed
    case permissionDenied = "permission_denied"
    case screenLocked = "screen_locked"
    case busy
    case cancelled
    case invalidRequest = "invalid_request"
    case specNotFound = "spec_not_found"
}

public struct RectDTO: Codable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(_ r: CGRect) {
        self.x = r.minX
        self.y = r.minY
        self.width = r.width
        self.height = r.height
    }
}

public struct PointDTO: Codable, Sendable {
    public let x: Double
    public let y: Double

    public init(_ p: CGPoint) {
        self.x = p.x
        self.y = p.y
    }
}

public struct MatchSummary: Codable, Sendable {
    public let displayId: UInt32
    public let anchorBbox: RectDTO
    public let targetRect: RectDTO
    public let targetPoint: PointDTO
    public let secondaryScore: Double?
    public let verifyScore: Double?

    public init(displayId: UInt32, match: AnchorMatch) {
        self.displayId = displayId
        self.anchorBbox = RectDTO(match.anchor.bbox)
        self.targetRect = RectDTO(match.targetRect)
        self.targetPoint = PointDTO(match.targetPoint)
        self.secondaryScore = match.secondaryScore
        self.verifyScore = match.verifyScore
    }
}

public struct CalibratedScales: Codable, Sendable, Equatable {
    public let anchor: Double?
    public let target: Double?
    public let success: Double?

    public init(anchor: Double? = nil, target: Double? = nil, success: Double? = nil) {
        self.anchor = anchor
        self.target = target
        self.success = success
    }

    public var hasAny: Bool { anchor != nil || target != nil || success != nil }
}

public struct ActionResponse: Codable, Sendable {
    public let ok: Bool
    public let status: ActionStatus
    public let requestId: String
    public let spec: String
    public let elapsedMs: Int
    public let attempts: Int
    public let match: MatchSummary?
    public let postVerifyScore: Double?
    public let calibratedScales: CalibratedScales?
    public let diagnostic: String?
    public let error: String?
    public let failureDumpPath: String?

    public init(
        ok: Bool,
        status: ActionStatus,
        requestId: String,
        spec: String,
        elapsedMs: Int,
        attempts: Int,
        match: MatchSummary? = nil,
        postVerifyScore: Double? = nil,
        calibratedScales: CalibratedScales? = nil,
        diagnostic: String? = nil,
        error: String? = nil,
        failureDumpPath: String? = nil
    ) {
        self.ok = ok
        self.status = status
        self.requestId = requestId
        self.spec = spec
        self.elapsedMs = elapsedMs
        self.attempts = attempts
        self.match = match
        self.postVerifyScore = postVerifyScore
        self.calibratedScales = calibratedScales
        self.diagnostic = diagnostic
        self.error = error
        self.failureDumpPath = failureDumpPath
    }
}
