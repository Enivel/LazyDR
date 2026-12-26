import Foundation
import CoreGraphics
import ScreenCaptureKit
import VisualAnchorCore

public enum ScreenCaptureError: Error, CustomStringConvertible {
    case timeout
    case imageConversionFailed(UInt32)

    public var description: String {
        switch self {
        case .timeout: return "ScreenCaptureKit 截屏超时"
        case .imageConversionFailed(let id): return "显示器 \(id) 图像转 sRGB 失败"
        }
    }
}

/// 基于 ScreenCaptureKit 的多屏截屏适配器：统一渲染到 sRGB RGBA8，并加 3 秒看门狗防止系统服务卡死。
public final class MacScreenProvider: ScreenProvider, @unchecked Sendable {
    private let watchdogSeconds: Double
    private let lock = NSLock()
    private var verifiedBySCKit = false
    private var cachedShareable: (displays: [SCDisplay], ownWindows: [SCWindow], fetchedAt: ContinuousClock.Instant)? = nil

    public init(watchdogSeconds: Double = 3.0) {
        self.watchdogSeconds = watchdogSeconds
    }

    public func hasScreenCapturePermission() -> Bool {
        CGPreflightScreenCaptureAccess() || lock.withLock { verifiedBySCKit }
    }

    /// 主动向系统申请屏幕录制权限（通过 CGRequestScreenCaptureAccess + 真实 SCKit 截屏探测强制触发 macOS TCC 注册与弹窗）。
    @discardableResult
    public func requestScreenCapturePermission() -> Bool {
        let granted = CGRequestScreenCaptureAccess()
        if granted {
            lock.withLock { verifiedBySCKit = true }
            return true
        }
        Task.detached { [weak self] in
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
                  let first = content.displays.first else {
                return
            }
            let filter = SCContentFilter(display: first, excludingWindows: [])
            let cfg = SCStreamConfiguration()
            cfg.width = 64
            cfg.height = 64
            cfg.showsCursor = false
            if let _ = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
                self?.lock.withLock { self?.verifiedBySCKit = true }
            }
        }
        return false
    }

    public func isScreenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        if let locked = dict["CGSSessionScreenIsLocked"] as? Bool, locked {
            return true
        }
        if let onConsole = dict["kCGSSessionOnConsoleKey"] as? Bool, !onConsole {
            return true
        }
        return false
    }

    public func captureAllDisplays() async throws -> [DisplaySnapshot] {
        let started = ContinuousClock.now
        let snapshots = try await withWatchdog(seconds: watchdogSeconds) {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let ownPID = ProcessInfo.processInfo.processIdentifier
            let ownWindows = content.windows.filter { $0.owningApplication?.processID == ownPID }
            let displays = content.displays.sorted { $0.displayID < $1.displayID }
            var results: [DisplaySnapshot] = []
            results.reserveCapacity(displays.count)

            for display in displays {
                let bounds = CGDisplayBounds(display.displayID)
                let filter = SCContentFilter(display: display, excludingWindows: ownWindows)
                let cfg = SCStreamConfiguration()
                let mode = CGDisplayCopyDisplayMode(display.displayID)
                let pixelWidth = mode.map { Int($0.pixelWidth) } ?? Int(CGDisplayPixelsWide(display.displayID))
                let pixelHeight = mode.map { Int($0.pixelHeight) } ?? Int(CGDisplayPixelsHigh(display.displayID))
                let targetW = max(1, pixelWidth > 0 ? pixelWidth : display.width)
                let targetH = max(1, pixelHeight > 0 ? pixelHeight : display.height)
                cfg.width = targetW
                cfg.height = targetH
                cfg.showsCursor = false
                cfg.scalesToFit = false

                let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                let scale = bounds.width > 0 ? Double(cgImage.width) / bounds.width : 1.0
                let frame = try Self.convertToSRGBFrame(
                    image: cgImage,
                    displayID: display.displayID,
                    scale: max(0.5, scale),
                    origin: bounds.origin
                )
                results.append(DisplaySnapshot(displayID: display.displayID, frame: frame))
            }
            return results
        }
        let elapsed = ContinuousClock.now - started
        let ms = Int((Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15).rounded())
        let desc = snapshots.map { "\($0.displayID):\($0.frame.width)x\($0.frame.height)@\(String(format: "%.2g", $0.frame.scale))x" }.joined(separator: ",")
        AppLogger.shared.log("DEBUG", "截屏完成 \(snapshots.count) 屏 [\(desc)] 耗时 \(ms)ms")
        return snapshots
    }

    public func captureRegion(displayID: UInt32, regionPx: CGRect?) async throws -> DisplaySnapshot? {
        let started = ContinuousClock.now
        let snapshot: DisplaySnapshot? = try await withWatchdog(seconds: watchdogSeconds) {
            let now = ContinuousClock.now
            let cached: (display: SCDisplay, ownWindows: [SCWindow])? = self.lock.withLock {
                guard let c = self.cachedShareable,
                      now - c.fetchedAt < .milliseconds(1500),
                      let match = c.displays.first(where: { $0.displayID == displayID }) else {
                    return nil
                }
                return (match, c.ownWindows)
            }

            let targetDisplay: SCDisplay
            let ownWindows: [SCWindow]
            if let cached {
                targetDisplay = cached.display
                ownWindows = cached.ownWindows
            } else {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let ownPID = ProcessInfo.processInfo.processIdentifier
                let own = content.windows.filter { $0.owningApplication?.processID == ownPID }
                let displays = content.displays.sorted { $0.displayID < $1.displayID }
                self.lock.withLock {
                    self.cachedShareable = (displays, own, ContinuousClock.now)
                }
                guard let found = displays.first(where: { $0.displayID == displayID }) ?? displays.first else {
                    return nil
                }
                targetDisplay = found
                ownWindows = own
            }

            let bounds = CGDisplayBounds(targetDisplay.displayID)
            let filter = SCContentFilter(display: targetDisplay, excludingWindows: ownWindows)
            let cfg = SCStreamConfiguration()
            let mode = CGDisplayCopyDisplayMode(targetDisplay.displayID)
            let pixelWidth = mode.map { Int($0.pixelWidth) } ?? Int(CGDisplayPixelsWide(targetDisplay.displayID))
            let pixelHeight = mode.map { Int($0.pixelHeight) } ?? Int(CGDisplayPixelsHigh(targetDisplay.displayID))
            let fullW = max(1, pixelWidth > 0 ? pixelWidth : targetDisplay.width)
            let fullH = max(1, pixelHeight > 0 ? pixelHeight : targetDisplay.height)
            let displayScale = bounds.width > 0 ? Double(fullW) / bounds.width : 1.0
            cfg.showsCursor = false
            cfg.scalesToFit = false

            if let regionPx, !regionPx.isNull, !regionPx.isEmpty {
                let x0 = max(0.0, floor(regionPx.minX / displayScale))
                let y0 = max(0.0, floor(regionPx.minY / displayScale))
                let x1 = min(bounds.width, ceil(regionPx.maxX / displayScale))
                let y1 = min(bounds.height, ceil(regionPx.maxY / displayScale))
                let rw = x1 - x0
                let rh = y1 - y0
                if rw >= 16.0 && rh >= 16.0 {
                    cfg.sourceRect = CGRect(x: x0, y: y0, width: rw, height: rh)
                    cfg.width = max(1, Int((rw * displayScale).rounded()))
                    cfg.height = max(1, Int((rh * displayScale).rounded()))
                    let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                    let actualScale = Double(cgImage.width) / rw
                    let origin = CGPoint(x: bounds.origin.x + x0, y: bounds.origin.y + y0)
                    let frame = try Self.convertToSRGBFrame(
                        image: cgImage,
                        displayID: targetDisplay.displayID,
                        scale: max(0.5, actualScale),
                        origin: origin
                    )
                    return DisplaySnapshot(displayID: targetDisplay.displayID, frame: frame)
                }
            }

            cfg.width = fullW
            cfg.height = fullH
            let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            let scale = bounds.width > 0 ? Double(cgImage.width) / bounds.width : 1.0
            let frame = try Self.convertToSRGBFrame(
                image: cgImage,
                displayID: targetDisplay.displayID,
                scale: max(0.5, scale),
                origin: bounds.origin
            )
            return DisplaySnapshot(displayID: targetDisplay.displayID, frame: frame)
        }
        if let snap = snapshot {
            let elapsed = ContinuousClock.now - started
            let ms = Int((Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15).rounded())
            AppLogger.shared.log("DEBUG", "局部截屏 屏\(snap.displayID) [\(snap.frame.width)x\(snap.frame.height)@\(String(format: "%.2g", snap.frame.scale))x] 耗时 \(ms)ms")
        }
        return snapshot
    }

    private static func convertToSRGBFrame(
        image: CGImage,
        displayID: UInt32,
        scale: Double,
        origin: CGPoint
    ) throws -> ScreenFrame {
        let w = image.width
        let h = image.height
        var buffer = [UInt8](repeating: 0, count: w * h * 4)
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &buffer,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw ScreenCaptureError.imageConversionFailed(displayID)
        }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ScreenFrame(pixels: buffer, width: w, height: h, scale: scale, origin: origin)
    }

    private func withWatchdog<T: Sendable>(
        seconds: Double,
        operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask {
                try await operation()
            }
            group.addTask {
                try await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
                throw ScreenCaptureError.timeout
            }
            guard let first = try await group.next() else {
                throw ScreenCaptureError.timeout
            }
            group.cancelAll()
            return first
        }
    }
}
