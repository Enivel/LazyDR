import Foundation
import CoreGraphics
import VisualAnchorCore

// 回归测试入口。
//   va --spec <path> --image <png> [--name <name>] [--scale <1|2>] [--origin <x,y>] [--expect <x,y>] [--expect-miss] [--max-error 20]
//   va --manifest <json> [--spec <fallback-spec>] [--verbose]
//
// 这是本次重构的核心目标：检测能在离线图片上被验证，不依赖截屏权限、不依赖 GUI。

struct Arguments {
    var spec: String?
    var manifest: String?
    var image: String?
    var scale: Double = 1.0
    var origin: CGPoint = .zero
    var expect: CGPoint?
    var expectMiss = false
    var maxError: Double = 20
    var name: String = "case"
    var verbose = false
}

func parsePoint(_ raw: String?) -> CGPoint? {
    guard let s = raw else { return nil }
    let parts = s.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    return parts.count == 2 ? CGPoint(x: parts[0], y: parts[1]) : nil
}

func parseArguments() -> Arguments {
    var a = Arguments()
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let arg = it.next() {
        switch arg {
        case "--spec":        a.spec = it.next()
        case "--manifest":    a.manifest = it.next()
        case "--image":       a.image = it.next()
        case "--scale":       a.scale = Double(it.next() ?? "1") ?? 1
        case "--origin":      if let p = parsePoint(it.next()) { a.origin = p }
        case "--max-error":   a.maxError = Double(it.next() ?? "20") ?? 20
        case "--name", "--case": a.name = it.next() ?? "case"
        case "--expect-miss": a.expectMiss = true
        case "--verbose":     a.verbose = true
        case "--expect":      a.expect = parsePoint(it.next())
        default: break
        }
    }
    return a
}

// MARK: - 单例

struct CaseOutcome {
    let name: String
    let passed: Bool
    let detail: String
}

func runCase(name: String, image: String, scale: Double, origin: CGPoint, spec: AnchorSpec,
             expect: CGPoint?, expectPoint: CGPoint?, maxError: Double, verbose: Bool) -> CaseOutcome {
    let started = Date()
    do {
        let frame = try ScreenFrameLoader.loadPNG(at: image, scale: scale, origin: origin)
        let outcome = AnchorLocator.locate(in: frame, spec: spec)
        let ms = Date().timeIntervalSince(started) * 1000

        guard let match = outcome.match else {
            return CaseOutcome(name: name, passed: false,
                               detail: String(format: "未命中 (%.0fms)\n      %@", ms, outcome.describe()))
        }

        // 期望值默认在「像素」空间标注；也支持直接校验全局逻辑坐标 targetPoint
        let px = CGPoint(x: match.targetRect.midX, y: match.targetRect.midY)
        var detail = String(format: "锚点 %.0fx%.0f → 目标像素 (%.0f,%.0f) (%.0fms)",
                            match.anchor.width, match.anchor.height, px.x, px.y, ms)
        if let s = match.secondaryScore { detail += String(format: " 二次%.2f", s) }
        if let v = match.verifyScore { detail += String(format: " 校验%.2f", v) }
        if verbose { detail += "\n      " + outcome.describe() }

        var ok = true
        if let expect {
            let err = hypot(px.x - expect.x, px.y - expect.y)
            detail += String(format: " · 误差 %.1fpx（阈值 %.0f）", err, maxError)
            if err > maxError { ok = false }
        }
        if let expectPoint {
            let ptErr = hypot(match.targetPoint.x - expectPoint.x, match.targetPoint.y - expectPoint.y)
            let maxPtErr = maxError / scale
            detail += String(format: " · 全局点 (%.1f,%.1f) 误差 %.1fpt（阈值 %.0fpt）",
                             match.targetPoint.x, match.targetPoint.y, ptErr, maxPtErr)
            if ptErr > maxPtErr { ok = false }
        }
        return CaseOutcome(name: name, passed: ok, detail: detail)
    } catch {
        return CaseOutcome(name: name, passed: false, detail: "载入失败: \(error)")
    }
}

/// 负例：应当**不**命中；可选断言淘汰诊断包含特定关键字
func runNegativeCase(name: String, image: String, scale: Double, origin: CGPoint,
                     spec: AnchorSpec, expectReasonContains: String? = nil) -> CaseOutcome {
    do {
        let frame = try ScreenFrameLoader.loadPNG(at: image, scale: scale, origin: origin)
        let outcome = AnchorLocator.locate(in: frame, spec: spec)
        if outcome.isHit {
            let m = outcome.match!
            return CaseOutcome(name: name, passed: false,
                               detail: String(format: "误命中！目标 (%.0f,%.0f)", m.targetPoint.x, m.targetPoint.y))
        }
        let summary = outcome.describe()
        if let needle = expectReasonContains, !summary.contains(needle) {
            return CaseOutcome(name: name, passed: false,
                               detail: "拒绝原因不符（期望包含「\(needle)」）· " + summary)
        }
        return CaseOutcome(name: name, passed: true, detail: "正确拒绝 · " + summary)
    } catch {
        return CaseOutcome(name: name, passed: false, detail: "载入失败: \(error)")
    }
}

// MARK: - 用例清单

struct Manifest: Decodable {
    struct Case: Decodable {
        let name: String
        let image: String
        let scale: Double
        let originX: Double?
        let originY: Double?
        let spec: String?
        let expectX: Double?
        let expectY: Double?
        let expectPointX: Double?
        let expectPointY: Double?
        let maxError: Double?
        let expectMiss: Bool?
        let expectReasonContains: String?
        let verifyInsetOverride: Double?
    }
    let cases: [Case]
}

func resolvePath(_ raw: String, relativeTo baseDir: URL) -> String {
    if raw.hasPrefix("/") { return raw }
    return URL(fileURLWithPath: raw, relativeTo: baseDir).standardizedFileURL.path
}

// MARK: - 主流程

let args = parseArguments()

var fallbackSpec: AnchorSpec? = nil
if let specPath = args.spec {
    do {
        fallbackSpec = try AnchorSpecLoader.load(at: specPath)
    } catch {
        FileHandle.standardError.write("spec 载入失败: \(error)\n".data(using: .utf8)!)
        exit(2)
    }
}

var outcomes: [CaseOutcome] = []
let headerTitle: String

if let manifestPath = args.manifest {
    headerTitle = "manifest: \(manifestPath)"
    do {
        let manifestURL = URL(fileURLWithPath: manifestPath).standardizedFileURL
        let data = try Data(contentsOf: manifestURL)
        let manifest = try JSONDecoder().decode(Manifest.self, from: data)
        let baseDir = manifestURL.deletingLastPathComponent()

        for c in manifest.cases {
            let imgPath = resolvePath(c.image, relativeTo: baseDir)
            let origin = CGPoint(x: c.originX ?? 0, y: c.originY ?? 0)

            var caseSpec: AnchorSpec
            if let rel = c.spec {
                let sp = resolvePath(rel, relativeTo: baseDir)
                do {
                    caseSpec = try AnchorSpecLoader.load(at: sp)
                } catch {
                    outcomes.append(CaseOutcome(name: c.name, passed: false,
                                                detail: "spec 载入失败 \(rel): \(error)"))
                    continue
                }
            } else if let fallbackSpec {
                caseSpec = fallbackSpec
            } else {
                outcomes.append(CaseOutcome(name: c.name, passed: false,
                                            detail: "缺少 spec（用例未声明 spec 且未传 --spec）"))
                continue
            }

            if let insetOverride = c.verifyInsetOverride {
                caseSpec.verify?.inset = insetOverride
            }

            if c.expectMiss == true {
                outcomes.append(runNegativeCase(
                    name: c.name, image: imgPath, scale: c.scale, origin: origin,
                    spec: caseSpec, expectReasonContains: c.expectReasonContains
                ))
                continue
            }

            let expect: CGPoint? = (c.expectX != nil && c.expectY != nil)
                ? CGPoint(x: c.expectX!, y: c.expectY!) : nil
            let expectPoint: CGPoint? = (c.expectPointX != nil && c.expectPointY != nil)
                ? CGPoint(x: c.expectPointX!, y: c.expectPointY!) : nil
            outcomes.append(runCase(
                name: c.name, image: imgPath, scale: c.scale, origin: origin,
                spec: caseSpec, expect: expect, expectPoint: expectPoint,
                maxError: c.maxError ?? args.maxError, verbose: args.verbose
            ))
        }
    } catch {
        FileHandle.standardError.write("manifest 载入失败: \(error)\n".data(using: .utf8)!)
        exit(2)
    }
} else if let image = args.image {
    guard let spec = fallbackSpec else {
        FileHandle.standardError.write("单图模式缺少 --spec\n".data(using: .utf8)!)
        exit(2)
    }
    headerTitle = "spec: \(spec.name)"
    if args.expectMiss {
        outcomes.append(runNegativeCase(name: args.name, image: image, scale: args.scale,
                                        origin: args.origin, spec: spec))
    } else {
        outcomes.append(runCase(name: args.name, image: image, scale: args.scale, origin: args.origin,
                                spec: spec, expect: args.expect, expectPoint: nil,
                                maxError: args.maxError, verbose: args.verbose))
    }
} else {
    FileHandle.standardError.write("需要 --image 或 --manifest\n".data(using: .utf8)!)
    exit(2)
}

// MARK: - 输出

print(headerTitle)
print(String(repeating: "─", count: 64))
var failures = 0
for o in outcomes {
    let mark = o.passed ? "PASS" : "FAIL"
    if !o.passed { failures += 1 }
    print("[\(mark)] \(o.name)")
    print("      \(o.detail)")
}
print(String(repeating: "─", count: 64))
print("\(outcomes.count - failures)/\(outcomes.count) 通过")
exit(failures == 0 ? 0 : 1)