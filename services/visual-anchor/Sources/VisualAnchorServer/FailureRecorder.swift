import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import VisualAnchorCore

/// 失败现场自动落盘：保存最后一帧 sRGB PNG（可直接用 va CLI 回放）+ 诊断 report.json，滚动保留最近 N 份。
public actor FailureRecorder {
    private struct FailureReport: Codable {
        let requestId: String
        let spec: String
        let status: ActionStatus
        let error: String
        let displayID: UInt32?
        let scale: Double?
        let diagnostic: String?
        let recordedAt: String
    }

    public let rootDir: URL
    public let maxEntries: Int

    public init(rootDir: URL, maxEntries: Int = 20) {
        self.rootDir = rootDir.standardizedFileURL
        self.maxEntries = max(1, maxEntries)
    }

    public func record(_ ctx: FailureContext) -> String? {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: rootDir, withIntermediateDirectories: true)
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let stamp = formatter.string(from: Date()).replacingOccurrences(of: ":", with: "-")
            let dirName = "\(stamp)_\(sanitize(ctx.requestId))"
            let entryDir = rootDir.appendingPathComponent(dirName, isDirectory: true)
            try fm.createDirectory(at: entryDir, withIntermediateDirectories: true)

            if let frame = ctx.frame {
                let pngURL = entryDir.appendingPathComponent("frame.png")
                try writePNG(frame: frame, to: pngURL)
            }

            let report = FailureReport(
                requestId: ctx.requestId,
                spec: ctx.specName,
                status: ctx.status,
                error: ctx.error,
                displayID: ctx.displayID,
                scale: ctx.frame?.scale,
                diagnostic: ctx.diagnostic,
                recordedAt: ISO8601DateFormatter().string(from: Date())
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(report)
            try data.write(to: entryDir.appendingPathComponent("report.json"))

            pruneOldEntries(fm: fm)
            return entryDir.path
        } catch {
            return nil
        }
    }

    private func pruneOldEntries(fm: FileManager) {
        guard let items = try? fm.contentsOfDirectory(
            at: rootDir,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let dirs = items.filter {
            (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
        }.sorted { $0.lastPathComponent < $1.lastPathComponent }

        if dirs.count > maxEntries {
            for old in dirs.prefix(dirs.count - maxEntries) {
                try? fm.removeItem(at: old)
            }
        }
    }

    private func sanitize(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        return raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }.reduce("") { $0 + String($1) }
    }

    private func writePNG(frame: ScreenFrame, to url: URL) throws {
        guard frame.width > 0, frame.height > 0 else { return }
        let data = Data(frame.pixels)
        guard let provider = CGDataProvider(data: data as CFData) else { return }
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let cgImage = CGImage(
            width: frame.width,
            height: frame.height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: frame.width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        ) else { return }

        guard let dest = CGImageDestinationCreateWithURL(
            url as CFURL,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else { return }
        CGImageDestinationAddImage(dest, cgImage, nil)
        CGImageDestinationFinalize(dest)
    }
}
