import Foundation
import VisualAnchorCore

public struct SpecInfo: Codable, Sendable {
    public let name: String
    public let file: String
    public let anchorMode: AnchorMode
    public let hasSecondary: Bool
    public let hasVerify: Bool
    public let hasPostVerify: Bool
}

public struct SpecReloadResult: Codable, Sendable {
    public let ok: Bool
    public let loaded: [SpecInfo]
    public let skipped: [String: String]
}

public enum SpecRegistryError: Error, CustomStringConvertible {
    case invalidSlug(String)
    case specNotFound(String)

    public var description: String {
        switch self {
        case .invalidSlug(let s): return "规则文件名无效: \(s)"
        case .specNotFound(let f): return "未找到规则文件: \(f)"
        }
    }
}

/// 线程安全规格库：扫描 specs 目录加载所有合法 AnchorSpec，支持热重载、模板路径解析及三图规则持久化。
public final class SpecRegistry: @unchecked Sendable {
    private let lock = NSLock()
    public let specsDir: URL
    private var byName: [String: AnchorSpec] = [:]
    private var orderedInfos: [SpecInfo] = []
    private var skippedFiles: [String: String] = [:]

    public init(specsDir: URL) {
        self.specsDir = specsDir.standardizedFileURL
    }

    @discardableResult
    public func reload() -> SpecReloadResult {
        let fm = FileManager.default
        var nextMap: [String: AnchorSpec] = [:]
        var nextInfos: [SpecInfo] = []
        var nextSkipped: [String: String] = [:]

        let files = ((try? fm.contentsOfDirectory(at: specsDir, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension.lowercased() == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }

        for url in files {
            let filename = url.lastPathComponent
            // 跳过回归/压测 manifest 清单
            if filename == "regression.json" || filename.hasPrefix("stress_") {
                continue
            }
            do {
                let spec = try AnchorSpecLoader.load(at: url.path)
                nextMap[spec.name] = spec
                let stem = url.deletingPathExtension().lastPathComponent
                if nextMap[stem] == nil {
                    nextMap[stem] = spec
                }
                nextMap[filename] = spec
                nextInfos.append(SpecInfo(
                    name: spec.name,
                    file: filename,
                    anchorMode: spec.anchorMode ?? .color,
                    hasSecondary: spec.secondary != nil,
                    hasVerify: spec.verify != nil,
                    hasPostVerify: spec.postVerify != nil
                ))
            } catch {
                nextSkipped[filename] = "\(error)"
            }
        }

        lock.withLock {
            self.byName = nextMap
            self.orderedInfos = nextInfos
            self.skippedFiles = nextSkipped
        }

        return SpecReloadResult(ok: true, loaded: nextInfos, skipped: nextSkipped)
    }

    public func spec(named name: String) -> AnchorSpec? {
        lock.withLock { byName[name] }
    }

    public func listSpecs() -> [SpecInfo] {
        lock.withLock { orderedInfos }
    }

    public func resolveAssetURL(_ rawPath: String?, relativeToSpecFile filename: String? = nil) -> URL? {
        guard let rawPath, !rawPath.isEmpty else { return nil }
        if rawPath.hasPrefix("/") {
            return URL(fileURLWithPath: rawPath).standardizedFileURL
        }
        let baseDir: URL
        if let filename {
            baseDir = specsDir.appendingPathComponent(filename).deletingLastPathComponent()
        } else {
            baseDir = specsDir
        }
        return URL(fileURLWithPath: rawPath, relativeTo: baseDir).standardizedFileURL
    }

    public func loadEditableSpec(file: String) -> (spec: AnchorSpec, specURL: URL)? {
        let url = specsDir.appendingPathComponent(file).standardizedFileURL
        guard url.deletingLastPathComponent() == specsDir,
              let spec = try? AnchorSpecLoader.load(at: url.path) else {
            return nil
        }
        return (spec, url)
    }

    public func resolveTemplate(at path: String, scale: Double) throws -> TemplateImage {
        let resolved: String
        if path.hasPrefix("/") {
            resolved = path
        } else {
            resolved = URL(fileURLWithPath: path, relativeTo: specsDir).standardizedFileURL.path
        }
        return try TemplateImage.loadPNG(at: resolved, scale: scale)
    }

    /// 持久化保存三图规则与对应 PNG 资源到 `<specsDir>/<slug>.json` 与 `<specsDir>/assets/<slug>/`，并立即热重载。
    @discardableResult
    public func saveRule(
        slug rawSlug: String,
        spec inputSpec: AnchorSpec,
        anchorPNG: Data?,
        targetPNG: Data?,
        successPNG: Data?,
        disappearPNG: Data? = nil
    ) throws -> SpecReloadResult {
        let slug = Self.sanitizeSlug(rawSlug)
        guard !slug.isEmpty, slug != "regression", !slug.hasPrefix("stress_") else {
            throw SpecRegistryError.invalidSlug(rawSlug)
        }

        let fm = FileManager.default
        try fm.createDirectory(at: specsDir, withIntermediateDirectories: true)

        let assetsRelDir = "assets/\(slug)"
        let assetsDir = specsDir.appendingPathComponent(assetsRelDir, isDirectory: true)
        if anchorPNG != nil || targetPNG != nil || successPNG != nil || disappearPNG != nil {
            try fm.createDirectory(at: assetsDir, withIntermediateDirectories: true)
        }

        var spec = inputSpec
        if let anchorPNG {
            let fileURL = assetsDir.appendingPathComponent("anchor.png")
            try anchorPNG.write(to: fileURL)
            spec.anchorTemplate = "\(assetsRelDir)/anchor.png"
        }

        if let targetPNG {
            let fileURL = assetsDir.appendingPathComponent("target.png")
            try targetPNG.write(to: fileURL)
            if var sec = spec.secondary {
                sec.template = "\(assetsRelDir)/target.png"
                spec.secondary = sec
            }
        }

        if let successPNG {
            let fileURL = assetsDir.appendingPathComponent("success.png")
            try successPNG.write(to: fileURL)
            if var pv = spec.postVerify {
                pv.template = "\(assetsRelDir)/success.png"
                spec.postVerify = pv
            }
        }

        if let disappearPNG {
            let fileURL = assetsDir.appendingPathComponent("disappear.png")
            try disappearPNG.write(to: fileURL)
            if var pv = spec.postVerify {
                pv.disappearTemplate = "\(assetsRelDir)/disappear.png"
                spec.postVerify = pv
            }
        }

        let specURL = specsDir.appendingPathComponent("\(slug).json")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let jsonData = try encoder.encode(spec)
        try jsonData.write(to: specURL)

        return reload()
    }

    /// 局部写回自动校准后的图 1 / 图 2 / 图 3 倍率，避免磁盘规则下次重开继续错配，并立即热重载。
    @discardableResult
    public func updateTemplateScales(
        file: String,
        anchorScale: Double? = nil,
        targetScale: Double? = nil,
        successScale: Double? = nil
    ) throws -> SpecReloadResult {
        let specURL = specsDir.appendingPathComponent(file).standardizedFileURL
        guard specURL.deletingLastPathComponent() == specsDir,
              FileManager.default.fileExists(atPath: specURL.path) else {
            throw SpecRegistryError.specNotFound(file)
        }
        var spec = try AnchorSpecLoader.load(at: specURL.path)
        var changed = false

        if let anchorScale, spec.anchorTemplateScale != anchorScale {
            spec.anchorTemplateScale = anchorScale
            if let tpl = spec.loadedAnchorTemplate {
                spec.offset.referenceAnchorHeight = max(4.0, Double(tpl.height) / anchorScale)
            }
            changed = true
        }
        if let targetScale, var sec = spec.secondary, sec.templateScale != targetScale {
            sec.templateScale = targetScale
            spec.secondary = sec
            if let tpl = sec.loadedTemplate {
                spec.offset.targetSize = max(6.0, Double(tpl.height) / targetScale)
            }
            changed = true
        }
        if let successScale, var pv = spec.postVerify, pv.templateScale != successScale {
            pv.templateScale = successScale
            spec.postVerify = pv
            changed = true
        }

        if changed {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let jsonData = try encoder.encode(spec)
            try jsonData.write(to: specURL)
            return reload()
        }
        return SpecReloadResult(ok: true, loaded: listSpecs(), skipped: [:])
    }

    @discardableResult
    public func deleteRule(file: String) throws -> SpecReloadResult {
        let fm = FileManager.default
        let specURL = specsDir.appendingPathComponent(file).standardizedFileURL
        guard specURL.deletingLastPathComponent() == specsDir,
              fm.fileExists(atPath: specURL.path) else {
            throw SpecRegistryError.specNotFound(file)
        }
        let stem = specURL.deletingPathExtension().lastPathComponent
        let assetsDir = specsDir.appendingPathComponent("assets/\(stem)", isDirectory: true)
        try fm.removeItem(at: specURL)
        if fm.fileExists(atPath: assetsDir.path) {
            try? fm.removeItem(at: assetsDir)
        }
        return reload()
    }

    public static func sanitizeSlug(_ raw: String) -> String {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out = ""
        var prevDash = false
        for ch in lowered {
            if ch.isASCII && (ch.isLetter || ch.isNumber) {
                out.append(ch)
                prevDash = false
            } else if ch == "_" || ch == "-" || ch == " " {
                if !out.isEmpty && !prevDash {
                    out.append(ch == "_" ? "_" : "-")
                    prevDash = true
                }
            }
        }
        while out.last == "-" || out.last == "_" {
            out.removeLast()
        }
        return out
    }
}
