import Foundation
import CoreGraphics
import ApplicationServices
import VisualAnchorCore

public enum InputInjectError: Error, CustomStringConvertible {
    case eventSourceCreationFailed
    case eventCreationFailed

    public var description: String {
        switch self {
        case .eventSourceCreationFailed: return "无法创建 CGEventSource"
        case .eventCreationFailed: return "无法创建鼠标 CGEvent"
        }
    }
}

/// 基于 Quartz CGEvent 的确定性鼠标事件注入器（移动 → 按下 → 停顿 → 抬起 → 可选复位光标）。
public final class MacInputInjector: InputInjector, @unchecked Sendable {
    public init() {}

    public func hasAccessibilityPermission() -> Bool {
        AXIsProcessTrusted()
    }

    /// 主动唤起系统「辅助功能」授权弹窗并将 App 注册到系统隐私列表。
    @discardableResult
    public func requestAccessibilityPermission() -> Bool {
        let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        return AXIsProcessTrustedWithOptions(opts)
    }

    public func click(at point: CGPoint, clickCount: Int, holdMs: Int, restoreCursor: Bool) async throws {
        let originalPos = CGEvent(source: nil)?.location
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw InputInjectError.eventSourceCreationFailed
        }
        source.localEventsSuppressionInterval = 0.0

        let timing = MouseTrajectory.humanClickTiming(baseHoldMs: holdMs)
        let actualTarget = CGPoint(
            x: point.x + timing.landingOffset.dx,
            y: point.y + timing.landingOffset.dy
        )

        let startPos = originalPos ?? actualTarget
        try await glide(
            from: startPos,
            to: actualTarget,
            source: source,
            overshootProbability: 0.45,
            label: "移动"
        )
        AppLogger.shared.log(
            "INFO",
            String(
                format: "[鼠标] 拟人点击 落点偏移=(%+.1f,%+.1f)pt 停顿=%dms 按压=%dms",
                timing.landingOffset.dx, timing.landingOffset.dy, timing.preClickPauseMs, timing.holdMs
            )
        )
        try await Task.sleep(for: .milliseconds(timing.preClickPauseMs))

        var currentPos = actualTarget
        let count = max(1, min(3, clickCount))
        for i in 1...count {
            try Task.checkCancellation()
            let clickTiming = (i == 1) ? timing : MouseTrajectory.humanClickTiming(baseHoldMs: holdMs)
            let upPos = CGPoint(
                x: currentPos.x + clickTiming.pressDrift.dx,
                y: currentPos.y + clickTiming.pressDrift.dy
            )
            guard let downEvt = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown,
                                        mouseCursorPosition: currentPos, mouseButton: .left),
                  let upEvt = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp,
                                      mouseCursorPosition: upPos, mouseButton: .left) else {
                throw InputInjectError.eventCreationFailed
            }
            downEvt.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            upEvt.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            downEvt.post(tap: .cghidEventTap)
            try await Task.sleep(for: .milliseconds(clickTiming.holdMs))
            if clickTiming.pressDrift.dx != 0 || clickTiming.pressDrift.dy != 0 {
                CGWarpMouseCursorPosition(upPos)
                CGAssociateMouseAndMouseCursorPosition(1)
            }
            upEvt.post(tap: .cghidEventTap)
            currentPos = upPos
            if i < count {
                try await Task.sleep(for: .milliseconds(clickTiming.interClickGapMs))
            }
        }

        if restoreCursor, let originalPos {
            try await Task.sleep(for: .milliseconds(timing.postClickRestorePauseMs))
            try await glide(
                from: currentPos,
                to: originalPos,
                source: source,
                overrideDurationMs: 240,
                overshootProbability: 0.0,
                label: "复位"
            )
        }
    }

    private func glide(
        from start: CGPoint,
        to end: CGPoint,
        source: CGEventSource,
        overrideDurationMs: Int? = nil,
        overshootProbability: Double = 0.45,
        label: String
    ) async throws {
        let waypoints = MouseTrajectory.generate(
            from: start,
            to: end,
            durationMs: overrideDurationMs,
            overshootProbability: overshootProbability
        )
        let dist = hypot(Double(end.x - start.x), Double(end.y - start.y))
        let totalMs = waypoints.reduce(0) { $0 + $1.delayMs }
        AppLogger.shared.log(
            "INFO",
            String(
                format: "[鼠标] 拟人轨迹%@ (%.0f,%.0f) → (%.0f,%.0f) 距离=%.0fpt 步数=%d 预计=%dms",
                label, start.x, start.y, end.x, end.y, dist, waypoints.count, totalMs
            )
        )

        var prev = start
        for wp in waypoints {
            try Task.checkCancellation()
            let deltaX = Int64((wp.point.x - prev.x).rounded())
            let deltaY = Int64((wp.point.y - prev.y).rounded())
            CGWarpMouseCursorPosition(wp.point)
            CGAssociateMouseAndMouseCursorPosition(1)
            if let moveEvt = CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                     mouseCursorPosition: wp.point, mouseButton: .left) {
                moveEvt.setIntegerValueField(.mouseEventDeltaX, value: deltaX)
                moveEvt.setIntegerValueField(.mouseEventDeltaY, value: deltaY)
                moveEvt.post(tap: .cghidEventTap)
            }
            prev = wp.point
            if wp.delayMs > 0 {
                try await Task.sleep(for: .milliseconds(wp.delayMs))
            }
        }
    }
}
