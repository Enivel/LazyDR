import Foundation

/// 统一文件日志 + 内存环形缓冲实时日志流（线程安全，供界面实时查看与定位排障）。
public final class AppLogger: @unchecked Sendable {
    public static let shared = AppLogger()

    private let lock = NSLock()
    private var logFileURL: URL
    private var lines: [String] = []
    private let maxLines = 200
    private let maxFileBytes: UInt64 = 2 * 1024 * 1024
    private var subscribers: [UUID: @Sendable ([String]) -> Void] = [:]

    private let formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withFullTime, .withFractionalSeconds]
        return f
    }()

    public init(logFileURL: URL? = nil) {
        let defaultURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/VisualAnchor/app.log")
        self.logFileURL = (logFileURL ?? defaultURL).standardizedFileURL
    }

    public var currentLogFileURL: URL {
        lock.withLock { logFileURL }
    }

    public func configure(logFileURL: URL) {
        lock.withLock {
            self.logFileURL = logFileURL.standardizedFileURL
        }
    }

    public func log(_ level: String = "INFO", _ message: String) {
        let stamp = formatter.string(from: Date())
        let entry = "[\(stamp)] [\(level)] \(message)"

        let (fileURL, snapshot, callbacks): (URL, [String], [@Sendable ([String]) -> Void]) = lock.withLock {
            lines.append(entry)
            if lines.count > maxLines {
                lines.removeFirst(lines.count - maxLines)
            }
            return (logFileURL, lines, Array(subscribers.values))
        }

        appendToFile(entry + "\n", url: fileURL)
        for cb in callbacks {
            cb(snapshot)
        }
    }

    public func recentLines() -> [String] {
        lock.withLock { lines }
    }

    public func clearMemory() {
        let callbacks: [@Sendable ([String]) -> Void] = lock.withLock {
            lines.removeAll()
            return Array(subscribers.values)
        }
        for cb in callbacks {
            cb([])
        }
    }

    @discardableResult
    public func subscribe(_ handler: @escaping @Sendable ([String]) -> Void) -> UUID {
        let id = UUID()
        let initial: [String] = lock.withLock {
            subscribers[id] = handler
            return lines
        }
        handler(initial)
        return id
    }

    public func unsubscribe(_ id: UUID) {
        lock.withLock {
            _ = subscribers.removeValue(forKey: id)
        }
    }

    private func appendToFile(_ line: String, url: URL) {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)

        if let attrs = try? fm.attributesOfItem(atPath: url.path),
           let size = attrs[.size] as? UInt64,
           size > maxFileBytes {
            if let existing = try? String(contentsOf: url, encoding: .utf8) {
                let tail = existing.split(separator: "\n", omittingEmptySubsequences: false)
                    .suffix(400)
                    .joined(separator: "\n")
                try? tail.write(to: url, atomically: true, encoding: .utf8)
            }
        }

        guard let data = line.data(using: .utf8) else { return }
        if fm.fileExists(atPath: url.path) {
            if let fh = try? FileHandle(forWritingTo: url) {
                defer { try? fh.close() }
                _ = try? fh.seekToEnd()
                try? fh.write(contentsOf: data)
            }
        } else {
            try? data.write(to: url)
        }
    }
}
