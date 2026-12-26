import SwiftUI
import AppKit
import UniformTypeIdentifiers
import VisualAnchorCore
import VisualAnchorServer

// MARK: - 图标 Slot 与分步测试结果模型

struct IconSlotData {
    var pngData: Data?
    var preview: NSImage?
    var scale: Double = 2.0
    var analysis: AnchorImageAnalysis?
}

struct StepTestFeedback {
    let ok: Bool
    let summary: String
    let detail: String
    let elapsedMs: Int
    let previewImage: NSImage?
}

@MainActor
final class ConfigWorkbenchModel: ObservableObject {
    @Published var specs: [SpecInfo] = []
    @Published var selectedFile: String? = nil

    @Published var ruleName: String = "my-action"
    @Published var fileSlug: String = "my-action"
    @Published var isEditingExisting = false

    // 第 1 步：图 1 标定锚点
    @Published var anchorSlot = IconSlotData()
    @Published var anchorMode: AnchorMode = .template
    @Published var anchorMinScore: Double = 0.72
    @Published var anchorAllowInvert: Bool = false
    @Published var step1Feedback: StepTestFeedback? = nil

    // 第 2 步：二次检测范围 (ROI) + 图 2 目标图标
    @Published var roiLeft: Double = 120
    @Published var roiTop: Double = -30
    @Published var roiWidth: Double = 180
    @Published var roiHeight: Double = 90
    @Published var targetSlot = IconSlotData()
    @Published var targetMinScore: Double = 0.72
    @Published var targetAllowInvert: Bool = false
    @Published var targetOffsetX: Double = 0
    @Published var targetOffsetY: Double = 0
    @Published var step2Feedback: StepTestFeedback? = nil

    // 第 3 步：图 3 成功验收图标与组合兜底条件
    @Published var enablePostVerify: Bool = true
    @Published var postVerifyKind: PostVerifyConfig.Kind = .successTemplate
    @Published var successSlot = IconSlotData()
    @Published var successMinScore: Double = 0.75
    @Published var successAllowInvert: Bool = false
    @Published var successUseROI: Bool = true
    @Published var successRoiLeft: Double = 120
    @Published var successRoiTop: Double = -30
    @Published var successRoiWidth: Double = 180
    @Published var successRoiHeight: Double = 90
    @Published var verifyDelayMs: Int = 120
    @Published var verifyTimeoutMs: Int = 2500
    @Published var verifyIntervalMs: Int = 80
    @Published var verifyMaxRetries: Int = 2
    @Published var verifyRetryDelayMs: Int = 300
    @Published var alsoPassIfTargetDisappeared: Bool = false
    @Published var enableDisappearTemplate: Bool = false
    @Published var disappearSlot = IconSlotData()
    @Published var disappearMinScore: Double = 0.68
    @Published var disappearAllowInvert: Bool = false
    @Published var step3Feedback: StepTestFeedback? = nil

    // 运行状态、延时与实测日志
    @Published var testDelaySeconds: Int = 2
    @Published var restoreCursorAfterTest: Bool = false
    @Published var statusBanner: String? = nil
    @Published var isBannerError = false
    @Published var isTesting = false
    @Published var lastTestResult: ActionResponse? = nil
    @Published var logLines: [String] = []

    @Published var screenGranted = false
    @Published var axGranted = false

    private var runningTask: Task<Void, Never>? = nil
    private var logSubscriptionID: UUID? = nil

    let registry: SpecRegistry
    let engine: ActionEngine
    let screen: MacScreenProvider
    let input: MacInputInjector
    let failureRecorder: FailureRecorder
    let port: UInt16
    let authRequired: Bool
    let onSpecsChanged: ((Int) -> Void)?
    let onRequestRestart: (() -> Void)?

    init(
        registry: SpecRegistry,
        engine: ActionEngine,
        screen: MacScreenProvider,
        input: MacInputInjector,
        failureRecorder: FailureRecorder,
        port: UInt16,
        authRequired: Bool,
        onSpecsChanged: ((Int) -> Void)? = nil,
        onRequestRestart: (() -> Void)? = nil
    ) {
        self.registry = registry
        self.engine = engine
        self.screen = screen
        self.input = input
        self.failureRecorder = failureRecorder
        self.port = port
        self.authRequired = authRequired
        self.onSpecsChanged = onSpecsChanged
        self.onRequestRestart = onRequestRestart
        self.logSubscriptionID = AppLogger.shared.subscribe { [weak self] lines in
            DispatchQueue.main.async {
                self?.logLines = lines
            }
        }
        refreshAll()
        if let first = specs.first {
            loadSpec(file: first.file)
        }
    }

    deinit {
        if let id = logSubscriptionID {
            AppLogger.shared.unsubscribe(id)
        }
    }

    func requestScreenPermission() {
        let granted = screen.requestScreenCapturePermission()
        refreshAll()
        if !granted {
            statusBanner = "已发起屏幕录制探测以注册 VisualAnchor；若系统未弹窗，请点「打开隐私设置」或点「定位 App」拖入列表，勾选后点「重启生效」。"
            isBannerError = false
        } else {
            statusBanner = "屏幕录制权限已就绪。"
            isBannerError = false
        }
    }

    func requestAXPermission() {
        let granted = input.requestAccessibilityPermission()
        refreshAll()
        if !granted {
            statusBanner = "已唤起辅助功能授权弹窗；如未看到弹窗，请点「打开隐私设置」或「定位 App」手动勾选。"
            isBannerError = false
        } else {
            statusBanner = "辅助功能权限已就绪。"
            isBannerError = false
        }
    }

    func requestAllPermissions() {
        if !screenGranted {
            _ = screen.requestScreenCapturePermission()
        }
        if !axGranted {
            _ = input.requestAccessibilityPermission()
        }
        refreshAll()
        statusBanner = "已同时申请录屏与辅助功能权限；若系统未自动弹窗，请点「打开隐私设置」并勾选，完成后点「重启生效」。"
        isBannerError = false
    }

    func openPrivacySettings() {
        let target = !screenGranted
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        if let url = URL(string: target) {
            NSWorkspace.shared.open(url)
        }
    }

    func revealAppInFinder() {
        let url = Bundle.main.bundleURL
        NSWorkspace.shared.activateFileViewerSelecting([url])
        statusBanner = "已在访达高亮 \(url.path)，可直接拖入系统隐私设置列表或点「+」选中。"
        isBannerError = false
    }

    func restartToApplyPermissions() {
        onRequestRestart?()
    }

    func refreshAll() {
        specs = registry.listSpecs()
        screenGranted = screen.hasScreenCapturePermission()
        axGranted = input.hasAccessibilityPermission()
    }

    func createNewRule() {
        selectedFile = nil
        isEditingExisting = false
        let suffix = specs.count + 1
        ruleName = "rule-\(suffix)"
        fileSlug = "rule-\(suffix)"
        anchorSlot = IconSlotData()
        anchorMode = .template
        anchorMinScore = 0.72
        anchorAllowInvert = false

        roiLeft = 120
        roiTop = -30
        roiWidth = 180
        roiHeight = 90
        targetSlot = IconSlotData()
        targetMinScore = 0.72
        targetAllowInvert = false
        targetOffsetX = 0
        targetOffsetY = 0

        enablePostVerify = true
        postVerifyKind = .successTemplate
        successSlot = IconSlotData()
        successMinScore = 0.75
        successAllowInvert = false
        successUseROI = true
        successRoiLeft = 120
        successRoiTop = -30
        successRoiWidth = 180
        successRoiHeight = 90
        verifyDelayMs = 120
        verifyTimeoutMs = 2500
        verifyIntervalMs = 80
        verifyMaxRetries = 2
        verifyRetryDelayMs = 300
        alsoPassIfTargetDisappeared = false
        enableDisappearTemplate = false
        disappearSlot = IconSlotData()
        disappearMinScore = 0.68
        disappearAllowInvert = false
        step1Feedback = nil
        step2Feedback = nil
        step3Feedback = nil
        lastTestResult = nil
        statusBanner = "已新建空白规则，请依次放入图 1、调整 ROI 范围、放入图 2 和图 3。"
        isBannerError = false
    }

    func loadSpec(file: String) {
        guard let loaded = registry.loadEditableSpec(file: file) else {
            statusBanner = "无法加载规则文件：\(file)"
            isBannerError = true
            return
        }
        let spec = loaded.spec
        selectedFile = file
        isEditingExisting = true
        ruleName = spec.name
        fileSlug = URL(fileURLWithPath: file).deletingPathExtension().lastPathComponent

        // 加载图 1
        anchorMode = spec.anchorMode ?? .color
        anchorMinScore = spec.anchorMinScore ?? 0.72
        anchorAllowInvert = spec.anchorAllowInvert ?? false
        if let url = registry.resolveAssetURL(spec.anchorTemplate, relativeToSpecFile: file),
           let data = try? Data(contentsOf: url) {
            let scale = spec.anchorTemplateScale ?? AnchorImageAnalyzer.detectImageScale(from: data)
            anchorSlot = IconSlotData(
                pngData: data,
                preview: NSImage(data: data),
                scale: scale,
                analysis: try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: scale)
            )
        } else {
            anchorSlot = IconSlotData()
        }

        // 加载 ROI 与图 2
        if let sec = spec.secondary {
            roiLeft = sec.roi.fromLeft
            roiTop = sec.roi.fromTop
            roiWidth = sec.roi.width
            roiHeight = sec.roi.height
            targetMinScore = sec.minScore ?? 0.72
            targetAllowInvert = sec.allowInvert ?? false
            targetOffsetX = sec.offsetX ?? 0
            targetOffsetY = sec.offsetY ?? 0

            if let url = registry.resolveAssetURL(sec.template, relativeToSpecFile: file),
               let data = try? Data(contentsOf: url) {
                let scale = sec.templateScale ?? AnchorImageAnalyzer.detectImageScale(from: data)
                targetSlot = IconSlotData(
                    pngData: data,
                    preview: NSImage(data: data),
                    scale: scale,
                    analysis: try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: scale)
                )
            } else {
                targetSlot = IconSlotData()
            }
        } else {
            roiLeft = spec.offset.fromLeft - 60
            roiTop = spec.offset.fromTop - 40
            roiWidth = 140
            roiHeight = 80
            targetSlot = IconSlotData()
        }

        // 加载图 3 成功验收
        if let pv = spec.postVerify {
            enablePostVerify = true
            postVerifyKind = pv.kind
            successMinScore = pv.minScore ?? 0.75
            successAllowInvert = pv.allowInvert ?? false
            if let pvRoi = pv.roi {
                successUseROI = true
                successRoiLeft = pvRoi.fromLeft
                successRoiTop = pvRoi.fromTop
                successRoiWidth = pvRoi.width
                successRoiHeight = pvRoi.height
            } else {
                successUseROI = false
                successRoiLeft = roiLeft
                successRoiTop = roiTop
                successRoiWidth = roiWidth
                successRoiHeight = roiHeight
            }
            verifyDelayMs = pv.delayMs ?? 120
            verifyTimeoutMs = pv.timeoutMs ?? 2500
            verifyIntervalMs = pv.intervalMs ?? 80
            verifyMaxRetries = pv.maxRetries ?? 2
            verifyRetryDelayMs = pv.retryDelayMs ?? 300
            alsoPassIfTargetDisappeared = pv.alsoPassIfTargetDisappeared ?? false
            disappearMinScore = pv.disappearMinScore ?? 0.68
            disappearAllowInvert = pv.disappearAllowInvert ?? false

            if let url = registry.resolveAssetURL(pv.template, relativeToSpecFile: file),
               let data = try? Data(contentsOf: url) {
                let scale = pv.templateScale ?? AnchorImageAnalyzer.detectImageScale(from: data)
                successSlot = IconSlotData(
                    pngData: data,
                    preview: NSImage(data: data),
                    scale: scale,
                    analysis: try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: scale)
                )
            } else {
                successSlot = IconSlotData()
            }

            if let dUrl = registry.resolveAssetURL(pv.disappearTemplate, relativeToSpecFile: file),
               let dData = try? Data(contentsOf: dUrl) {
                let dScale = pv.disappearTemplateScale ?? AnchorImageAnalyzer.detectImageScale(from: dData)
                enableDisappearTemplate = true
                disappearSlot = IconSlotData(
                    pngData: dData,
                    preview: NSImage(data: dData),
                    scale: dScale,
                    analysis: try? AnchorImageAnalyzer.analyze(pngData: dData, overrideScale: dScale)
                )
            } else {
                enableDisappearTemplate = false
                disappearSlot = IconSlotData()
            }
        } else {
            enablePostVerify = false
            successSlot = IconSlotData()
            alsoPassIfTargetDisappeared = false
            enableDisappearTemplate = false
            disappearSlot = IconSlotData()
        }

        step1Feedback = nil
        step2Feedback = nil
        step3Feedback = nil
        lastTestResult = nil
        statusBanner = "已载入规则：\(spec.name)"
        isBannerError = false
    }

    // MARK: - 图像导入（拖放 / 选文件 / 剪贴板，后台分析防卡主线程）

    func importImage(data rawData: Data, into slotIndex: Int) {
        statusBanner = "正在解析图 \(slotIndex)..."
        isBannerError = false
        AppLogger.shared.log("INFO", "开始解析图 \(slotIndex)（\(rawData.count) bytes）")
        let fallbackScale: Double = (slotIndex == 2 || slotIndex == 3 || slotIndex == 4) && anchorSlot.pngData != nil
            ? anchorSlot.scale
            : 2.0
        Task.detached(priority: .userInitiated) { [weak self] in
            guard let normalizedPNG = Self.normalizeToPNG(rawData) else {
                AppLogger.shared.log("WARN", "图 \(slotIndex) 图像解码失败（\(rawData.count) bytes）")
                await MainActor.run { [weak self] in
                    self?.statusBanner = "无法识别图片格式，请使用 PNG / JPG 截图。"
                    self?.isBannerError = true
                }
                return
            }
            let detectedScale = AnchorImageAnalyzer.detectImageScale(from: rawData, fallback: fallbackScale)
            let analysisResult: (analysis: AnchorImageAnalysis?, error: String?) = {
                do {
                    return (try AnchorImageAnalyzer.analyze(pngData: normalizedPNG, overrideScale: detectedScale), nil)
                } catch {
                    return (nil, error.localizedDescription)
                }
            }()
            let analysis = analysisResult.analysis
            let analysisError = analysisResult.error
            await MainActor.run { [weak self, analysis, analysisError] in
                guard let self else { return }
                let img = NSImage(data: normalizedPNG)
                let slot = IconSlotData(pngData: normalizedPNG, preview: img, scale: detectedScale, analysis: analysis)
                switch slotIndex {
                case 1:
                    self.anchorSlot = slot
                    self.step1Feedback = nil
                    if let analysis {
                        self.anchorMode = analysis.recommendedMode
                        self.statusBanner = "图 1 已导入：\(analysis.summary)"
                        AppLogger.shared.log("INFO", "导入图 1：\(analysis.summary)")
                    } else {
                        let msg = "图 1 已导入（分析提示：\(analysisError ?? "尺寸或通道异常")）"
                        self.statusBanner = msg
                        AppLogger.shared.log("WARN", msg)
                    }
                case 2:
                    self.targetSlot = slot
                    self.step2Feedback = nil
                    if let analysis {
                        let msg = String(format: "图 2 已导入：%.0f×%.0fpt (@%.2gx)", analysis.logicalWidth, analysis.logicalHeight, analysis.detectedScale)
                        self.statusBanner = msg
                        AppLogger.shared.log("INFO", msg)
                    } else {
                        let msg = "图 2 已导入（分析提示：\(analysisError ?? "尺寸或通道异常")）"
                        self.statusBanner = msg
                        AppLogger.shared.log("WARN", msg)
                    }
                case 3:
                    self.successSlot = slot
                    self.step3Feedback = nil
                    if let analysis {
                        let msg = String(format: "图 3 已导入：%.0f×%.0fpt (@%.2gx)", analysis.logicalWidth, analysis.logicalHeight, analysis.detectedScale)
                        self.statusBanner = msg
                        AppLogger.shared.log("INFO", msg)
                    } else {
                        let msg = "图 3 已导入（分析提示：\(analysisError ?? "尺寸或通道异常")）"
                        self.statusBanner = msg
                        AppLogger.shared.log("WARN", msg)
                    }
                default:
                    self.disappearSlot = slot
                    if let analysis {
                        let msg = String(format: "消失判定图已导入：%.0f×%.0fpt (@%.2gx)", analysis.logicalWidth, analysis.logicalHeight, analysis.detectedScale)
                        self.statusBanner = msg
                        AppLogger.shared.log("INFO", msg)
                    } else {
                        let msg = "消失判定图已导入（分析提示：\(analysisError ?? "尺寸或通道异常")）"
                        self.statusBanner = msg
                        AppLogger.shared.log("WARN", msg)
                    }
                }
                self.isBannerError = false
            }
        }
    }

    func updateSlotScale(slotIndex: Int, newScale: Double) {
        switch slotIndex {
        case 1:
            anchorSlot.scale = newScale
            if let data = anchorSlot.pngData {
                anchorSlot.analysis = try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: newScale)
            }
        case 2:
            targetSlot.scale = newScale
            if let data = targetSlot.pngData {
                targetSlot.analysis = try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: newScale)
            }
        case 3:
            successSlot.scale = newScale
            if let data = successSlot.pngData {
                successSlot.analysis = try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: newScale)
            }
        default:
            disappearSlot.scale = newScale
            if let data = disappearSlot.pngData {
                disappearSlot.analysis = try? AnchorImageAnalyzer.analyze(pngData: data, overrideScale: newScale)
            }
        }
    }

    @discardableResult
    private func applyCalibratedScales(
        anchor: Double? = nil,
        target: Double? = nil,
        success: Double? = nil
    ) -> String {
        guard anchor != nil || target != nil || success != nil else { return "" }
        var tags: [String] = []
        if let anchor {
            updateSlotScale(slotIndex: 1, newScale: anchor)
            tags.append("图1@\(anchor == 1.0 ? "1x" : "2x")")
        }
        if let target {
            updateSlotScale(slotIndex: 2, newScale: target)
            tags.append("图2@\(target == 1.0 ? "1x" : "2x")")
        }
        if let success {
            updateSlotScale(slotIndex: 3, newScale: success)
            tags.append("图3@\(success == 1.0 ? "1x" : "2x")")
        }
        if isEditingExisting, let file = selectedFile {
            if let res = try? registry.updateTemplateScales(
                file: file,
                anchorScale: anchor,
                targetScale: target,
                successScale: success
            ) {
                specs = registry.listSpecs()
                onSpecsChanged?(res.loaded.count)
                AppLogger.shared.log("INFO", "[自动校准] 已将缩放同步写入规则 \(file): \(tags.joined(separator: ", "))")
            }
            return " · 已自动校准并保存（\(tags.joined(separator: " / "))）"
        }
        return " · 已自动校准为（\(tags.joined(separator: " / "))）"
    }

    private func computeROIPreset(_ preset: String) -> (left: Double, top: Double, width: Double, height: Double)? {
        let aw = anchorSlot.analysis?.logicalWidth ?? 28
        let ah = anchorSlot.analysis?.logicalHeight ?? 28
        switch preset {
        case "right":
            return (aw + 16, -24, 220, max(84, ah + 48))
        case "left":
            return (-236, -24, 220, max(84, ah + 48))
        case "below":
            return (-40, ah + 8, max(160, aw + 80), 140)
        case "around":
            return (-90, -70, aw + 180, ah + 140)
        default:
            return nil
        }
    }

    func applyROIPreset(_ preset: String) {
        guard let box = computeROIPreset(preset) else { return }
        roiLeft = box.left
        roiTop = box.top
        roiWidth = box.width
        roiHeight = box.height
    }

    func applySuccessROIPreset(_ preset: String) {
        if preset == "sameAsStep2" {
            successRoiLeft = roiLeft
            successRoiTop = roiTop
            successRoiWidth = roiWidth
            successRoiHeight = roiHeight
            return
        }
        guard let box = computeROIPreset(preset) else { return }
        successRoiLeft = box.left
        successRoiTop = box.top
        successRoiWidth = box.width
        successRoiHeight = box.height
    }

    // MARK: - 组装、保存与实时测试

    private func buildInMemorySpec() -> Result<AnchorSpec, NSError> {
        let trimmedName = ruleName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            return .failure(NSError(domain: "VisualAnchor", code: 1, userInfo: [NSLocalizedDescriptionKey: "请填写规则名称"]))
        }

        // 已有磁盘规则可沿用未修改的默认 color/shape；新规则必须有图 1
        let existingSpec = selectedFile.flatMap { registry.loadEditableSpec(file: $0)?.spec }
        let analysis = anchorSlot.analysis
        let anchorH = analysis?.logicalHeight ?? existingSpec?.offset.referenceAnchorHeight ?? 28.0
        let targetSz = targetSlot.analysis?.logicalHeight ?? existingSpec?.offset.targetSize ?? 28.0

        let colorRule = analysis?.suggestedColor ?? existingSpec?.color ?? ColorRule()
        let shapeRule = analysis?.suggestedShape ?? existingSpec?.shape ?? ShapeRule(
            minWidth: 16, maxWidth: 64, minHeight: 16, maxHeight: 64,
            minArea: 180, maxArea: 4000, minAspect: 0.6, maxAspect: 1.6,
            minFillRatio: 0.4, dilateIterations: 1
        )

        var loadedAnchorTpl: TemplateImage? = existingSpec?.loadedAnchorTemplate
        if let data = anchorSlot.pngData {
            loadedAnchorTpl = try? Self.loadTemplate(fromPNGData: data, scale: anchorSlot.scale)
        }
        if anchorMode == .template && loadedAnchorTpl == nil {
            return .failure(NSError(domain: "VisualAnchor", code: 2, userInfo: [NSLocalizedDescriptionKey: "请先放入第 1 步「锚点图标（图 1）」"]))
        }

        var loadedTargetTpl: TemplateImage? = existingSpec?.secondary?.loadedTemplate
        if let data = targetSlot.pngData {
            loadedTargetTpl = try? Self.loadTemplate(fromPNGData: data, scale: targetSlot.scale)
        }

        let roi = ROIRule(fromLeft: roiLeft, fromTop: roiTop, width: max(16, roiWidth), height: max(16, roiHeight))
        var secondaryRule: SecondaryRule? = nil
        if let loadedTargetTpl {
            secondaryRule = SecondaryRule(
                kind: .template,
                roi: roi,
                template: existingSpec?.secondary?.template,
                templateScale: targetSlot.scale,
                minScore: targetMinScore,
                scales: TemplateMatcher.defaultROIScales,
                allowInvert: targetAllowInvert,
                offsetX: targetOffsetX == 0 ? nil : targetOffsetX,
                offsetY: targetOffsetY == 0 ? nil : targetOffsetY,
                loadedTemplate: loadedTargetTpl
            )
        } else if let existingSec = existingSpec?.secondary, existingSec.kind == .blob {
            var copy = existingSec
            copy.roi = roi
            secondaryRule = copy
        } else {
            return .failure(NSError(domain: "VisualAnchor", code: 3, userInfo: [NSLocalizedDescriptionKey: "请先放入第 2 步「二次检测目标图标（图 2）」"]))
        }

        var postVerifyConfig: PostVerifyConfig? = nil
        if enablePostVerify {
            var loadedDisappearTpl: TemplateImage? = nil
            if enableDisappearTemplate {
                loadedDisappearTpl = existingSpec?.postVerify?.loadedDisappearTemplate
                if let dData = disappearSlot.pngData {
                    loadedDisappearTpl = try? Self.loadTemplate(fromPNGData: dData, scale: disappearSlot.scale)
                }
                guard loadedDisappearTpl != nil else {
                    return .failure(NSError(domain: "VisualAnchor", code: 5, userInfo: [NSLocalizedDescriptionKey: "已开启「指定某张图消失」，请放入消失判定图（或在下方取消勾选）"]))
                }
            }
            let disappearTargetFlag: Bool? = (postVerifyKind != .targetDisappeared && alsoPassIfTargetDisappeared) ? true : nil

            if postVerifyKind == .successTemplate {
                var loadedSuccessTpl: TemplateImage? = existingSpec?.postVerify?.loadedTemplate
                if let data = successSlot.pngData {
                    loadedSuccessTpl = try? Self.loadTemplate(fromPNGData: data, scale: successSlot.scale)
                }
                guard let loadedSuccessTpl else {
                    return .failure(NSError(domain: "VisualAnchor", code: 4, userInfo: [NSLocalizedDescriptionKey: "已开启成功图标验收，请放入第 3 步「成功图标（图 3）」"]))
                }
                let successROI = ROIRule(
                    fromLeft: successRoiLeft,
                    fromTop: successRoiTop,
                    width: max(16, successRoiWidth),
                    height: max(16, successRoiHeight)
                )
                postVerifyConfig = PostVerifyConfig(
                    kind: .successTemplate,
                    delayMs: verifyDelayMs,
                    timeoutMs: verifyTimeoutMs,
                    intervalMs: verifyIntervalMs,
                    maxRetries: verifyMaxRetries,
                    retryDelayMs: verifyRetryDelayMs,
                    template: existingSpec?.postVerify?.template,
                    templateScale: successSlot.scale,
                    minScore: successMinScore,
                    allowInvert: successAllowInvert,
                    roi: successUseROI ? successROI : nil,
                    alsoPassIfTargetDisappeared: disappearTargetFlag,
                    disappearTemplate: enableDisappearTemplate ? existingSpec?.postVerify?.disappearTemplate : nil,
                    disappearTemplateScale: enableDisappearTemplate ? disappearSlot.scale : nil,
                    disappearMinScore: enableDisappearTemplate ? disappearMinScore : nil,
                    disappearAllowInvert: enableDisappearTemplate ? disappearAllowInvert : nil,
                    loadedTemplate: loadedSuccessTpl,
                    loadedDisappearTemplate: loadedDisappearTpl
                )
            } else {
                postVerifyConfig = PostVerifyConfig(
                    kind: postVerifyKind,
                    delayMs: verifyDelayMs,
                    timeoutMs: verifyTimeoutMs,
                    intervalMs: verifyIntervalMs,
                    maxRetries: verifyMaxRetries,
                    retryDelayMs: verifyRetryDelayMs,
                    alsoPassIfTargetDisappeared: disappearTargetFlag,
                    disappearTemplate: enableDisappearTemplate ? existingSpec?.postVerify?.disappearTemplate : nil,
                    disappearTemplateScale: enableDisappearTemplate ? disappearSlot.scale : nil,
                    disappearMinScore: enableDisappearTemplate ? disappearMinScore : nil,
                    disappearAllowInvert: enableDisappearTemplate ? disappearAllowInvert : nil,
                    loadedDisappearTemplate: loadedDisappearTpl
                )
            }
        }

        let offsetRule = OffsetRule(
            fromLeft: roi.fromLeft + roi.width * 0.5,
            fromTop: roi.fromTop + roi.height * 0.5,
            referenceAnchorHeight: max(4.0, anchorH),
            targetSize: max(6.0, targetSz)
        )

        let spec = AnchorSpec(
            name: trimmedName,
            anchorMode: anchorMode,
            anchorTemplate: existingSpec?.anchorTemplate,
            anchorTemplateScale: anchorSlot.scale,
            anchorMinScore: anchorMinScore,
            anchorAllowInvert: anchorAllowInvert,
            color: colorRule,
            shape: shapeRule,
            offset: offsetRule,
            verify: existingSpec?.verify,
            secondary: secondaryRule,
            postVerify: postVerifyConfig,
            loadedAnchorTemplate: loadedAnchorTpl
        )
        return .success(spec)
    }

    func saveCurrentRule() {
        switch buildInMemorySpec() {
        case .failure(let err):
            statusBanner = err.localizedDescription
            isBannerError = true
        case .success(let spec):
            let slugInput = fileSlug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? spec.name : fileSlug
            do {
                let res = try registry.saveRule(
                    slug: slugInput,
                    spec: spec,
                    anchorPNG: anchorSlot.pngData,
                    targetPNG: targetSlot.pngData,
                    successPNG: (enablePostVerify && postVerifyKind == .successTemplate) ? successSlot.pngData : nil,
                    disappearPNG: (enablePostVerify && enableDisappearTemplate) ? disappearSlot.pngData : nil
                )
                refreshAll()
                let cleanSlug = SpecRegistry.sanitizeSlug(slugInput)
                selectedFile = "\(cleanSlug).json"
                fileSlug = cleanSlug
                isEditingExisting = true
                onSpecsChanged?(res.loaded.count)
                statusBanner = "已保存并热加载：\(spec.name)（POST /v1/act 传入 {\"spec\":\"\(spec.name)\"} 即可调用）"
                isBannerError = false
            } catch {
                statusBanner = "保存失败：\(error)"
                isBannerError = true
            }
        }
    }

    func deleteSelectedRule() {
        guard let file = selectedFile else { return }
        do {
            let res = try registry.deleteRule(file: file)
            refreshAll()
            onSpecsChanged?(res.loaded.count)
            if let first = specs.first {
                loadSpec(file: first.file)
            } else {
                createNewRule()
            }
            statusBanner = "已删除规则：\(file)"
            isBannerError = false
        } catch {
            statusBanner = "删除失败：\(error)"
            isBannerError = true
        }
    }

    func cancelRunningTest() {
        runningTask?.cancel()
        runningTask = nil
        isTesting = false
        statusBanner = "已取消当前测试。"
        isBannerError = false
        AppLogger.shared.log("WARN", "用户手动取消测试")
    }

    // MARK: - 独立分步测试（第 1 步 / 第 2 步 / 第 3 步均可在后台线程单独验证并预览截图）

    private func buildStep1OnlySpec() -> Result<AnchorSpec, NSError> {
        let existingSpec = selectedFile.flatMap { registry.loadEditableSpec(file: $0)?.spec }
        let analysis = anchorSlot.analysis
        let anchorH = analysis?.logicalHeight ?? existingSpec?.offset.referenceAnchorHeight ?? 28.0
        let colorRule = analysis?.suggestedColor ?? existingSpec?.color ?? ColorRule()
        let shapeRule = analysis?.suggestedShape ?? existingSpec?.shape ?? ShapeRule(
            minWidth: 16, maxWidth: 64, minHeight: 16, maxHeight: 64,
            minArea: 180, maxArea: 4000, minAspect: 0.6, maxAspect: 1.6,
            minFillRatio: 0.4, dilateIterations: 1
        )
        var loadedAnchorTpl: TemplateImage? = existingSpec?.loadedAnchorTemplate
        if let data = anchorSlot.pngData {
            loadedAnchorTpl = try? Self.loadTemplate(fromPNGData: data, scale: anchorSlot.scale)
        }
        if anchorMode == .template && loadedAnchorTpl == nil {
            return .failure(NSError(domain: "VisualAnchor", code: 2, userInfo: [NSLocalizedDescriptionKey: "请先放入第 1 步「锚点图标（图 1）」"]))
        }
        let spec = AnchorSpec(
            name: ruleName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "step1-preview" : ruleName,
            anchorMode: anchorMode,
            anchorTemplate: existingSpec?.anchorTemplate,
            anchorTemplateScale: anchorSlot.scale,
            anchorMinScore: anchorMinScore,
            anchorAllowInvert: anchorAllowInvert,
            color: colorRule,
            shape: shapeRule,
            offset: OffsetRule(fromLeft: anchorH * 0.5, fromTop: anchorH * 0.5, referenceAnchorHeight: max(4, anchorH), targetSize: max(6, anchorH)),
            loadedAnchorTemplate: loadedAnchorTpl
        )
        return .success(spec)
    }

    func testStep1Only() {
        if !screen.hasScreenCapturePermission() {
            requestScreenPermission()
            return
        }
        switch buildStep1OnlySpec() {
        case .failure(let err):
            statusBanner = err.localizedDescription
            isBannerError = true
        case .success(let spec):
            let anchorData = anchorSlot.pngData
            let currentScale = anchorSlot.scale
            let mode = anchorMode
            startBackgroundTest(label: "第 1 步锚点单独测试") { [self] delaySec in
                if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
                try Task.checkCancellation()

                let started = ContinuousClock.now
                let snapshots = try await self.screen.captureAllDisplays()
                let ordered = snapshots.sorted { $0.displayID < $1.displayID }

                func evaluate(_ candidateSpec: AnchorSpec) -> (
                    hit: (snap: DisplaySnapshot, outcome: LocateOutcome, score: Double)?,
                    diagSnap: DisplaySnapshot?,
                    diagOutcome: LocateOutcome?,
                    diag: String
                ) {
                    var bestHit: (snap: DisplaySnapshot, outcome: LocateOutcome, score: Double)? = nil
                    var fallbackSnap: DisplaySnapshot? = nil
                    var fallbackOutcome: LocateOutcome? = nil
                    var diags: [String] = []

                    for snap in ordered {
                        let outcome = AnchorLocator.locate(in: snap.frame, spec: candidateSpec)
                        if fallbackOutcome == nil || (fallbackOutcome?.candidates.isEmpty == true && !outcome.candidates.isEmpty) {
                            fallbackOutcome = outcome
                            fallbackSnap = snap
                        }
                        if let m = outcome.match {
                            let sc = m.anchorScore ?? 0
                            if bestHit == nil || sc > bestHit!.score + 1e-6 {
                                bestHit = (snap, outcome, sc)
                            }
                        } else {
                            diags.append("[显示器\(snap.displayID)] \(outcome.describe())")
                        }
                    }
                    let diagText = diags.isEmpty ? "无可用显示器" : diags.joined(separator: " ; ")
                    return (bestHit, fallbackSnap, fallbackOutcome, diagText)
                }

                var finalEval = evaluate(spec)
                var calibratedScale: Double? = nil

                if finalEval.hit == nil, mode == .template, let anchorData {
                    let altScale: Double = currentScale >= 1.5 ? 1.0 : 2.0
                    if let altTpl = try? Self.loadTemplate(fromPNGData: anchorData, scale: altScale) {
                        let altAnalysis = try? AnchorImageAnalyzer.analyze(pngData: anchorData, overrideScale: altScale)
                        var altSpec = spec
                        altSpec.anchorTemplateScale = altScale
                        altSpec.loadedAnchorTemplate = altTpl
                        if let altAnalysis {
                            altSpec.color = altAnalysis.suggestedColor
                            altSpec.shape = altAnalysis.suggestedShape
                            altSpec.offset.referenceAnchorHeight = max(4, altAnalysis.logicalHeight)
                        }
                        let altEval = evaluate(altSpec)
                        if altEval.hit != nil {
                            finalEval = altEval
                            calibratedScale = altScale
                        }
                    }
                }

                let ms = Self.elapsedMillis(since: started)
                let newCalibratedScale = calibratedScale
                if let hit = finalEval.hit, let m = hit.outcome.match {
                    let snap = hit.snap
                    let crop = Self.renderAnnotatedCrop(
                        frame: snap.frame,
                        focusRect: m.anchor.bbox.insetBy(dx: -80 * snap.frame.scale, dy: -60 * snap.frame.scale),
                        anchorBox: m.anchor.bbox,
                        roiBox: nil,
                        targetBox: nil,
                        targetCrossPt: nil
                    )
                    let calibPreview = newCalibratedScale.map { " · 已自动校准为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
                    let msg = String(format: "命中显示器 %u · 像素框 (%.0f,%.0f %.0fx%.0f) · 耗时 %dms%@",
                                     snap.displayID, m.anchor.bbox.minX, m.anchor.bbox.minY, m.anchor.bbox.width, m.anchor.bbox.height, ms, calibPreview)
                    AppLogger.shared.log("INFO", "[单测图1] \(msg)")
                    await MainActor.run {
                        let calibSuffix = self.applyCalibratedScales(anchor: newCalibratedScale)
                        self.step1Feedback = StepTestFeedback(ok: true, summary: "图 1 命中成功", detail: msg, elapsedMs: ms, previewImage: crop)
                        self.statusBanner = "图 1 单独测试命中（\(ms)ms）\(calibSuffix)"
                        self.isBannerError = false
                    }
                } else {
                    let diag = finalEval.diag
                    AppLogger.shared.log("WARN", "[单测图1] 未命中 (\(ms)ms) \(diag)")
                    let crop = finalEval.diagSnap.flatMap {
                        Self.renderAnnotatedCrop(frame: $0.frame, focusRect: CGRect(x: 0, y: 0, width: $0.frame.width, height: $0.frame.height),
                                                 anchorBox: nil, roiBox: nil, targetBox: nil, targetCrossPt: nil)
                    }
                    await MainActor.run {
                        self.step1Feedback = StepTestFeedback(ok: false, summary: "图 1 未命中", detail: diag, elapsedMs: ms, previewImage: crop)
                        self.statusBanner = "图 1 未命中：\(diag)"
                        self.isBannerError = true
                    }
                }
            }
        }
    }

    func testStep2Pipeline() {
        if !screen.hasScreenCapturePermission() {
            requestScreenPermission()
            return
        }
        let s1Spec: AnchorSpec
        switch buildStep1OnlySpec() {
        case .failure(let err):
            statusBanner = err.localizedDescription
            isBannerError = true
            return
        case .success(let s):
            s1Spec = s
        }

        let existingSpec = selectedFile.flatMap { registry.loadEditableSpec(file: $0)?.spec }
        var loadedTargetTpl: TemplateImage? = existingSpec?.secondary?.loadedTemplate
        if let data = targetSlot.pngData {
            loadedTargetTpl = try? Self.loadTemplate(fromPNGData: data, scale: targetSlot.scale)
        }
        guard let loadedTargetTpl else {
            statusBanner = "请先放入第 2 步「目标图标（图 2）」"
            isBannerError = true
            return
        }

        let roi = ROIRule(fromLeft: roiLeft, fromTop: roiTop, width: max(16, roiWidth), height: max(16, roiHeight))
        var secSpec = s1Spec
        secSpec.secondary = SecondaryRule(
            kind: .template,
            roi: roi,
            templateScale: targetSlot.scale,
            minScore: targetMinScore,
            scales: TemplateMatcher.defaultROIScales,
            allowInvert: targetAllowInvert,
            offsetX: targetOffsetX == 0 ? nil : targetOffsetX,
            offsetY: targetOffsetY == 0 ? nil : targetOffsetY,
            loadedTemplate: loadedTargetTpl
        )
        let fullSpec = secSpec
        let targetData = targetSlot.pngData
        let currentTargetScale = targetSlot.scale

        startBackgroundTest(label: "第 2 步（图1→ROI→图2）测试") { [self] delaySec in
            if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
            try Task.checkCancellation()

            let started = ContinuousClock.now
            let snapshots = try await self.screen.captureAllDisplays()
            let ordered = snapshots.sorted { $0.displayID < $1.displayID }

            func evaluate(_ candidateSpec: AnchorSpec) -> (
                hit: (snap: DisplaySnapshot, match: AnchorMatch, score: Double)?,
                diagSnap: DisplaySnapshot?,
                diagOutcome: LocateOutcome?,
                diag: String
            ) {
                var bestHit: (snap: DisplaySnapshot, match: AnchorMatch, score: Double)? = nil
                var fallbackSnap: DisplaySnapshot? = nil
                var fallbackOutcome: LocateOutcome? = nil
                var diags: [String] = []

                for snap in ordered {
                    let outcome = AnchorLocator.locate(in: snap.frame, spec: candidateSpec)
                    if fallbackOutcome == nil || (fallbackOutcome?.candidates.isEmpty == true && !outcome.candidates.isEmpty) {
                        fallbackOutcome = outcome
                        fallbackSnap = snap
                    }
                    if let m = outcome.match {
                        let sc = m.secondaryScore ?? m.anchorScore ?? 0
                        if bestHit == nil || sc > bestHit!.score + 1e-6 {
                            bestHit = (snap, m, sc)
                        }
                    } else {
                        diags.append("[显示器\(snap.displayID)] \(outcome.describe())")
                    }
                }
                let diagText = diags.isEmpty ? "未检测到可用显示器" : diags.joined(separator: " ; ")
                return (bestHit, fallbackSnap, fallbackOutcome, diagText)
            }

            var finalEval = evaluate(fullSpec)
            var calibratedScale: Double? = nil

            if finalEval.hit == nil, let targetData {
                let altScale: Double = currentTargetScale >= 1.5 ? 1.0 : 2.0
                if let altTpl = try? Self.loadTemplate(fromPNGData: targetData, scale: altScale) {
                    var altSpec = fullSpec
                    if var sec = altSpec.secondary {
                        sec.templateScale = altScale
                        sec.loadedTemplate = altTpl
                        altSpec.secondary = sec
                    }
                    let altEval = evaluate(altSpec)
                    if altEval.hit != nil {
                        finalEval = altEval
                        calibratedScale = altScale
                    }
                }
            }

            let ms = Self.elapsedMillis(since: started)
            let newCalibratedScale = calibratedScale
            let calibSuffix = newCalibratedScale.map { " · 已自动校准图 2 为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
            if let hit = finalEval.hit {
                let snap = hit.snap
                let m = hit.match
                let pxScale = m.effectiveScale
                let roiRect = CGRect(
                    x: m.anchor.bbox.minX + roi.fromLeft * pxScale,
                    y: m.anchor.bbox.minY + roi.fromTop * pxScale,
                    width: roi.width * pxScale,
                    height: roi.height * pxScale
                )
                let focus = m.anchor.bbox.union(roiRect).insetBy(dx: -40 * snap.frame.scale, dy: -30 * snap.frame.scale)
                let targetCenterPx = CGPoint(
                    x: (m.targetPoint.x - snap.frame.origin.x) * snap.frame.scale,
                    y: (m.targetPoint.y - snap.frame.origin.y) * snap.frame.scale
                )
                let preview = Self.renderAnnotatedCrop(
                    frame: snap.frame,
                    focusRect: focus,
                    anchorBox: m.anchor.bbox,
                    roiBox: roiRect,
                    targetBox: m.targetRect,
                    targetCrossPt: targetCenterPx
                )
                let msg = String(format: "命中显示器 %u · 图2得分 %.2f · 目标全局坐标 (%.1f, %.1f) · 耗时 %dms%@",
                                 snap.displayID, m.secondaryScore ?? 0, m.targetPoint.x, m.targetPoint.y, ms, calibSuffix)
                AppLogger.shared.log("INFO", "[单测图1→ROI→图2] \(msg)")
                await MainActor.run {
                    let savedSuffix = self.applyCalibratedScales(target: newCalibratedScale)
                    self.step2Feedback = StepTestFeedback(ok: true, summary: "图 1 → ROI → 图 2 命中", detail: msg, elapsedMs: ms, previewImage: preview)
                    self.statusBanner = "第 2 步命中（显示器 \(snap.displayID)，得分 \(String(format: "%.2f", m.secondaryScore ?? 0))，\(ms)ms）\(savedSuffix)"
                    self.isBannerError = false
                }
            } else {
                // 未命中时，若找到了图 1 候选，把图 1 + 蓝色 ROI 框画出来，方便用户直观看出 ROI 是否偏了
                let preview: NSImage?
                if let snap = finalEval.diagSnap, let firstAnchor = finalEval.diagOutcome?.candidates.first?.blob {
                    let pxScale = (firstAnchor.height / snap.frame.scale) / max(4, fullSpec.offset.referenceAnchorHeight) * snap.frame.scale
                    let roiRect = CGRect(
                        x: firstAnchor.bbox.minX + roi.fromLeft * pxScale,
                        y: firstAnchor.bbox.minY + roi.fromTop * pxScale,
                        width: roi.width * pxScale,
                        height: roi.height * pxScale
                    )
                    let focus = firstAnchor.bbox.union(roiRect).insetBy(dx: -40 * snap.frame.scale, dy: -30 * snap.frame.scale)
                    preview = Self.renderAnnotatedCrop(
                        frame: snap.frame, focusRect: focus,
                        anchorBox: firstAnchor.bbox, roiBox: roiRect, targetBox: nil, targetCrossPt: nil
                    )
                } else {
                    preview = nil
                }
                let diag = finalEval.diag
                AppLogger.shared.log("WARN", "[单测图1→ROI→图2] 未命中 (\(ms)ms) \(diag)")
                await MainActor.run {
                    self.step2Feedback = StepTestFeedback(ok: false, summary: "图 2 未在 ROI 内命中", detail: diag, elapsedMs: ms, previewImage: preview)
                    self.statusBanner = "第 2 步未命中：\(diag)"
                    self.isBannerError = true
                }
            }
        }
    }

    func testStep2FullScreenOnly() {
        if !screen.hasScreenCapturePermission() {
            requestScreenPermission()
            return
        }
        let existingSpec = selectedFile.flatMap { registry.loadEditableSpec(file: $0)?.spec }
        var loadedTargetTpl: TemplateImage? = existingSpec?.secondary?.loadedTemplate
        if let data = targetSlot.pngData {
            loadedTargetTpl = try? Self.loadTemplate(fromPNGData: data, scale: targetSlot.scale)
        }
        guard let loadedTargetTpl else {
            statusBanner = "请先放入第 2 步「目标图标（图 2）」"
            isBannerError = true
            return
        }
        let minScore = targetMinScore
        let allowInvert = targetAllowInvert
        let targetData = targetSlot.pngData
        let currentScale = targetSlot.scale

        startBackgroundTest(label: "图 2 全屏独立测试") { [self] delaySec in
            if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
            try Task.checkCancellation()

            let started = ContinuousClock.now
            let snapshots = try await self.screen.captureAllDisplays()
            let ordered = snapshots.sorted { $0.displayID < $1.displayID }

            func searchBest(_ tpl: TemplateImage) throws -> (DisplaySnapshot, TemplateMatchResult)? {
                var bestHit: (DisplaySnapshot, TemplateMatchResult)? = nil
                for snap in ordered {
                    try Task.checkCancellation()
                    let fullROI = CGRect(x: 0, y: 0, width: snap.frame.width, height: snap.frame.height)
                    let hits = TemplateMatcher.matchCandidates(
                        template: tpl, in: snap.frame, roi: fullROI,
                        baseScale: snap.frame.scale / tpl.scale,
                        minScore: max(0.35, minScore - 0.15),
                        scaleFactors: TemplateMatcher.defaultFullScreenScales,
                        allowInvert: allowInvert,
                        maxCandidates: 3
                    )
                    if let top = hits.first, bestHit == nil || top.score > bestHit!.1.score + 1e-6 {
                        bestHit = (snap, top)
                    }
                }
                return bestHit
            }

            var bestHit = try searchBest(loadedTargetTpl)
            var calibratedScale: Double? = nil
            if bestHit == nil || bestHit!.1.score < minScore, let targetData {
                let altScale: Double = currentScale >= 1.5 ? 1.0 : 2.0
                if let altTpl = try? Self.loadTemplate(fromPNGData: targetData, scale: altScale),
                   let altHit = try searchBest(altTpl),
                   altHit.1.score >= minScore,
                   bestHit == nil || altHit.1.score > bestHit!.1.score + 0.08 {
                    bestHit = altHit
                    calibratedScale = altScale
                }
            }

            let ms = Self.elapsedMillis(since: started)
            let newCalibratedScale = calibratedScale
            let calibSuffix = newCalibratedScale.map { " · 已自动校准为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
            if let (snap, hit) = bestHit {
                let passed = hit.score >= minScore
                let focus = hit.rect.insetBy(dx: -80 * snap.frame.scale, dy: -60 * snap.frame.scale)
                let centerPx = CGPoint(x: hit.rect.midX, y: hit.rect.midY)
                let preview = Self.renderAnnotatedCrop(
                    frame: snap.frame, focusRect: focus,
                    anchorBox: nil, roiBox: nil, targetBox: hit.rect, targetCrossPt: centerPx
                )
                let ptX = hit.rect.midX / snap.frame.scale + snap.frame.origin.x
                let ptY = hit.rect.midY / snap.frame.scale + snap.frame.origin.y
                let msg = String(format: "显示器 %u · 最高得分 %.2f（阈值 %.2f）· 坐标 (%.1f, %.1f) · 耗时 %dms%@",
                                 snap.displayID, hit.score, minScore, ptX, ptY, ms, calibSuffix)
                AppLogger.shared.log(passed ? "INFO" : "WARN", "[全屏单测图2] \(msg)")
                await MainActor.run {
                    let savedSuffix = self.applyCalibratedScales(target: newCalibratedScale)
                    self.step2Feedback = StepTestFeedback(
                        ok: passed,
                        summary: passed ? "全屏单独识别图 2 成功" : "图 2 得分低于阈值",
                        detail: msg,
                        elapsedMs: ms,
                        previewImage: preview
                    )
                    self.statusBanner = passed ? "全屏单独测试图 2 成功（\(ms)ms）\(savedSuffix)" : "图 2 最高得分 \(String(format: "%.2f", hit.score)) < 阈值 \(String(format: "%.2f", minScore))"
                    self.isBannerError = !passed
                }
            } else {
                AppLogger.shared.log("WARN", "[全屏单测图2] 未发现明显匹配 (\(ms)ms)")
                await MainActor.run {
                    self.step2Feedback = StepTestFeedback(ok: false, summary: "图 2 未命中", detail: "全屏未找到得分 >= \(String(format: "%.2f", max(0.35, minScore - 0.15))) 的候选", elapsedMs: ms, previewImage: nil)
                    self.statusBanner = "图 2 全屏独立测试未命中"
                    self.isBannerError = true
                }
            }
        }
    }

    func testStep3Only(fullScreen: Bool = false) {
        if !screen.hasScreenCapturePermission() {
            requestScreenPermission()
            return
        }
        guard enablePostVerify else {
            statusBanner = "请先开启第 3 步验收开关"
            isBannerError = true
            return
        }
        guard postVerifyKind == .successTemplate else {
            statusBanner = "当前第 3 步选的是「\(postVerifyKind.rawValue)」，无需单独测图；可直接执行完整测试。"
            isBannerError = false
            return
        }

        let existingSpec = selectedFile.flatMap { registry.loadEditableSpec(file: $0)?.spec }
        var loadedSuccessTpl: TemplateImage? = existingSpec?.postVerify?.loadedTemplate
        if let data = successSlot.pngData {
            loadedSuccessTpl = try? Self.loadTemplate(fromPNGData: data, scale: successSlot.scale)
        }
        guard let loadedSuccessTpl else {
            statusBanner = "请先放入第 3 步「成功状态图标（图 3）」"
            isBannerError = true
            return
        }

        let minScore = successMinScore
        let allowInvert = successAllowInvert
        let useROI = successUseROI
        let successData = successSlot.pngData
        let currentScale = successSlot.scale
        let successROI = ROIRule(
            fromLeft: successRoiLeft,
            fromTop: successRoiTop,
            width: max(16, successRoiWidth),
            height: max(16, successRoiHeight)
        )

        // 全屏独立测试（显式点击「全屏单测图 3」时执行）
        if fullScreen {
            startBackgroundTest(label: "图 3 全屏独立测试") { [self] delaySec in
                if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
                try Task.checkCancellation()

                let started = ContinuousClock.now
                let snapshots = try await self.screen.captureAllDisplays()
                let ordered = snapshots.sorted { $0.displayID < $1.displayID }

                func searchFull(_ tpl: TemplateImage) throws -> (DisplaySnapshot, TemplateMatchResult)? {
                    var bestHit: (DisplaySnapshot, TemplateMatchResult)? = nil
                    for snap in ordered {
                        try Task.checkCancellation()
                        let fullROI = CGRect(x: 0, y: 0, width: snap.frame.width, height: snap.frame.height)
                        let hits = TemplateMatcher.matchCandidates(
                            template: tpl, in: snap.frame, roi: fullROI,
                            baseScale: snap.frame.scale / tpl.scale,
                            minScore: max(0.35, minScore - 0.15),
                            scaleFactors: TemplateMatcher.defaultFullScreenScales,
                            allowInvert: allowInvert,
                            maxCandidates: 3
                        )
                        if let top = hits.first, bestHit == nil || top.score > bestHit!.1.score + 1e-6 {
                            bestHit = (snap, top)
                        }
                    }
                    return bestHit
                }

                var bestHit = try searchFull(loadedSuccessTpl)
                var calibratedScale: Double? = nil
                if bestHit == nil || bestHit!.1.score < minScore, let successData {
                    let altScale: Double = currentScale >= 1.5 ? 1.0 : 2.0
                    if let altTpl = try? Self.loadTemplate(fromPNGData: successData, scale: altScale),
                       let altHit = try searchFull(altTpl),
                       altHit.1.score >= minScore,
                       bestHit == nil || altHit.1.score > bestHit!.1.score + 0.08 {
                        bestHit = altHit
                        calibratedScale = altScale
                    }
                }

                let ms = Self.elapsedMillis(since: started)
                let newCalibratedScale = calibratedScale
                let calibSuffix = newCalibratedScale.map { " · 已自动校准为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
                if let (snap, hit) = bestHit {
                    let passed = hit.score >= minScore
                    let focus = hit.rect.insetBy(dx: -70 * snap.frame.scale, dy: -50 * snap.frame.scale)
                    let preview = Self.renderAnnotatedCrop(
                        frame: snap.frame, focusRect: focus,
                        anchorBox: nil, roiBox: nil, targetBox: hit.rect,
                        targetCrossPt: CGPoint(x: hit.rect.midX, y: hit.rect.midY)
                    )
                    let ptX = hit.rect.midX / snap.frame.scale + snap.frame.origin.x
                    let ptY = hit.rect.midY / snap.frame.scale + snap.frame.origin.y
                    let msg = String(format: "全屏搜索 · 显示器 %u · 最高得分 %.2f（阈值 %.2f）· 坐标 (%.1f, %.1f) · 耗时 %dms%@",
                                     snap.displayID, hit.score, minScore, ptX, ptY, ms, calibSuffix)
                    AppLogger.shared.log(passed ? "INFO" : "WARN", "[全屏单测图3] \(msg)")
                    await MainActor.run {
                        let savedSuffix = self.applyCalibratedScales(success: newCalibratedScale)
                        self.step3Feedback = StepTestFeedback(
                            ok: passed,
                            summary: passed ? "全屏单独识别图 3 成功" : "图 3 得分低于阈值（未达成功态）",
                            detail: msg,
                            elapsedMs: ms,
                            previewImage: preview
                        )
                        self.statusBanner = passed ? "全屏单独测试图 3 成功（\(ms)ms）\(savedSuffix)" : "图 3 未达阈值（得分 \(String(format: "%.2f", hit.score)) < \(String(format: "%.2f", minScore))）"
                        self.isBannerError = !passed
                    }
                } else {
                    AppLogger.shared.log("WARN", "[全屏单测图3] 全屏搜索未发现匹配 (\(ms)ms)")
                    await MainActor.run {
                        self.step3Feedback = StepTestFeedback(ok: false, summary: "图 3 全屏未命中", detail: "全屏未找到符合条件的成功图标", elapsedMs: ms, previewImage: nil)
                        self.statusBanner = "图 3 全屏单独测试未命中"
                        self.isBannerError = true
                    }
                }
            }
            return
        }

        // 指定范围测试：严格只在第 3 步 ROI（或点击处 200x120pt）内搜索，绝不回退全屏误判
        let s1Spec: AnchorSpec
        switch buildStep1OnlySpec() {
        case .failure:
            statusBanner = "请先放入第 1 步「锚点图标（图 1）」以便定位第 3 步验收范围"
            isBannerError = true
            return
        case .success(let s):
            s1Spec = s
        }

        if useROI {
            var verifySpec = s1Spec
            verifySpec.secondary = SecondaryRule(
                kind: .template,
                roi: successROI,
                templateScale: currentScale,
                minScore: minScore,
                scales: TemplateMatcher.defaultROIScales,
                allowInvert: allowInvert,
                loadedTemplate: loadedSuccessTpl
            )
            let baseVerifySpec = verifySpec

            startBackgroundTest(label: "第 3 步（图1→ROI→图3）测试") { [self] delaySec in
                if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
                try Task.checkCancellation()

                let started = ContinuousClock.now
                let snapshots = try await self.screen.captureAllDisplays()
                let ordered = snapshots.sorted { $0.displayID < $1.displayID }

                func evaluate(_ candidateSpec: AnchorSpec) -> (
                    hit: (snap: DisplaySnapshot, match: AnchorMatch, score: Double)?,
                    diagSnap: DisplaySnapshot?,
                    diagOutcome: LocateOutcome?,
                    diag: String
                ) {
                    var bestHit: (snap: DisplaySnapshot, match: AnchorMatch, score: Double)? = nil
                    var fallbackSnap: DisplaySnapshot? = nil
                    var fallbackOutcome: LocateOutcome? = nil
                    var diags: [String] = []

                    for snap in ordered {
                        let outcome = AnchorLocator.locate(in: snap.frame, spec: candidateSpec)
                        if fallbackOutcome == nil || (fallbackOutcome?.candidates.isEmpty == true && !outcome.candidates.isEmpty) {
                            fallbackOutcome = outcome
                            fallbackSnap = snap
                        }
                        if let m = outcome.match {
                            let sc = m.secondaryScore ?? m.anchorScore ?? 0
                            if bestHit == nil || sc > bestHit!.score + 1e-6 {
                                bestHit = (snap, m, sc)
                            }
                        } else {
                            diags.append("[显示器\(snap.displayID)] \(outcome.describe())")
                        }
                    }
                    let diagText = diags.isEmpty ? "未检测到可用显示器" : diags.joined(separator: " ; ")
                    return (bestHit, fallbackSnap, fallbackOutcome, diagText)
                }

                var finalEval = evaluate(baseVerifySpec)
                var calibratedScale: Double? = nil

                if finalEval.hit == nil, let successData {
                    let altScale: Double = currentScale >= 1.5 ? 1.0 : 2.0
                    if let altTpl = try? Self.loadTemplate(fromPNGData: successData, scale: altScale) {
                        var altSpec = baseVerifySpec
                        if var sec = altSpec.secondary {
                            sec.templateScale = altScale
                            sec.loadedTemplate = altTpl
                            altSpec.secondary = sec
                        }
                        let altEval = evaluate(altSpec)
                        if altEval.hit != nil {
                            finalEval = altEval
                            calibratedScale = altScale
                        }
                    }
                }

                let ms = Self.elapsedMillis(since: started)
                let newCalibratedScale = calibratedScale
                let calibSuffix = newCalibratedScale.map { " · 已自动校准图 3 为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
                if let hit = finalEval.hit {
                    let snap = hit.snap
                    let m = hit.match
                    let pxScale = m.effectiveScale
                    let roiRect = CGRect(
                        x: m.anchor.bbox.minX + successROI.fromLeft * pxScale,
                        y: m.anchor.bbox.minY + successROI.fromTop * pxScale,
                        width: successROI.width * pxScale,
                        height: successROI.height * pxScale
                    )
                    let focus = m.anchor.bbox.union(roiRect).insetBy(dx: -40 * snap.frame.scale, dy: -30 * snap.frame.scale)
                    let targetCenterPx = CGPoint(
                        x: (m.targetPoint.x - snap.frame.origin.x) * snap.frame.scale,
                        y: (m.targetPoint.y - snap.frame.origin.y) * snap.frame.scale
                    )
                    let preview = Self.renderAnnotatedCrop(
                        frame: snap.frame,
                        focusRect: focus,
                        anchorBox: m.anchor.bbox,
                        roiBox: roiRect,
                        targetBox: m.targetRect,
                        targetCrossPt: targetCenterPx
                    )
                    let msg = String(format: "ROI内搜索 · 显示器 %u · 图3得分 %.2f（阈值 %.2f）· 坐标 (%.1f, %.1f) · 耗时 %dms%@",
                                     snap.displayID, m.secondaryScore ?? 0, minScore, m.targetPoint.x, m.targetPoint.y, ms, calibSuffix)
                    AppLogger.shared.log("INFO", "[单测图1→ROI→图3] 命中 \(msg)")
                    await MainActor.run {
                        let savedSuffix = self.applyCalibratedScales(success: newCalibratedScale)
                        self.step3Feedback = StepTestFeedback(
                            ok: true,
                            summary: "图 1 → ROI → 图 3 识别成功",
                            detail: msg,
                            elapsedMs: ms,
                            previewImage: preview
                        )
                        self.statusBanner = "第 3 步 ROI 验收命中（显示器 \(snap.displayID)，得分 \(String(format: "%.2f", m.secondaryScore ?? 0))，\(ms)ms）\(savedSuffix)"
                        self.isBannerError = false
                    }
                } else {
                    let preview: NSImage?
                    if let snap = finalEval.diagSnap, let firstAnchor = finalEval.diagOutcome?.candidates.first?.blob {
                        let pxScale = (firstAnchor.height / snap.frame.scale) / max(4, baseVerifySpec.offset.referenceAnchorHeight) * snap.frame.scale
                        let roiRect = CGRect(
                            x: firstAnchor.bbox.minX + successROI.fromLeft * pxScale,
                            y: firstAnchor.bbox.minY + successROI.fromTop * pxScale,
                            width: successROI.width * pxScale,
                            height: successROI.height * pxScale
                        )
                        let focus = firstAnchor.bbox.union(roiRect).insetBy(dx: -40 * snap.frame.scale, dy: -30 * snap.frame.scale)
                        preview = Self.renderAnnotatedCrop(
                            frame: snap.frame, focusRect: focus,
                            anchorBox: firstAnchor.bbox, roiBox: roiRect, targetBox: nil, targetCrossPt: nil
                        )
                    } else {
                        preview = nil
                    }
                    let diag = finalEval.diag
                    AppLogger.shared.log("WARN", "[单测图1→ROI→图3] 未命中 (\(ms)ms) \(diag)")
                    await MainActor.run {
                        self.step3Feedback = StepTestFeedback(ok: false, summary: "图 3 未在指定 ROI 内命中", detail: diag, elapsedMs: ms, previewImage: preview)
                        self.statusBanner = "第 3 步未在指定 ROI 内命中：\(diag)"
                        self.isBannerError = true
                    }
                }
            }
            return
        }

        // 「点击处周围 200x120pt」模式：先定位第 2 步点击点，再在该点周围 200x120pt 内查找图 3
        let step2Spec: AnchorSpec
        switch buildInMemorySpec() {
        case .success(let built):
            step2Spec = built
        case .failure:
            var loadedTargetTpl: TemplateImage? = existingSpec?.secondary?.loadedTemplate
            if let data = targetSlot.pngData {
                loadedTargetTpl = try? Self.loadTemplate(fromPNGData: data, scale: targetSlot.scale)
            }
            guard let loadedTargetTpl else {
                statusBanner = "当前为「点击处周围 200×120pt」模式：请先完成第 2 步配置以确定点击位置，或切换为「指定验收范围（ROI）」。"
                isBannerError = true
                return
            }
            var s = s1Spec
            s.secondary = SecondaryRule(
                kind: .template,
                roi: ROIRule(fromLeft: roiLeft, fromTop: roiTop, width: max(16, roiWidth), height: max(16, roiHeight)),
                templateScale: targetSlot.scale,
                minScore: targetMinScore,
                scales: TemplateMatcher.defaultROIScales,
                allowInvert: targetAllowInvert,
                offsetX: targetOffsetX == 0 ? nil : targetOffsetX,
                offsetY: targetOffsetY == 0 ? nil : targetOffsetY,
                loadedTemplate: loadedTargetTpl
            )
            step2Spec = s
        }

        startBackgroundTest(label: "第 3 步（点击处 200×120pt 内测图 3）") { [self] delaySec in
            if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
            try Task.checkCancellation()

            let started = ContinuousClock.now
            let snapshots = try await self.screen.captureAllDisplays()
            let ordered = snapshots.sorted { $0.displayID < $1.displayID }

            var bestPre: (snap: DisplaySnapshot, match: AnchorMatch, score: Double)? = nil
            var preDiags: [String] = []
            for snap in ordered {
                let outcome = AnchorLocator.locate(in: snap.frame, spec: step2Spec)
                if let m = outcome.match {
                    let sc = m.secondaryScore ?? m.anchorScore ?? 0
                    if bestPre == nil || sc > bestPre!.score + 1e-6 {
                        bestPre = (snap, m, sc)
                    }
                } else {
                    preDiags.append("[显示器\(snap.displayID)] \(outcome.describe())")
                }
            }

            let msBefore = Self.elapsedMillis(since: started)
            guard let pre = bestPre else {
                let diag = preDiags.isEmpty ? "未检测到可用显示器" : preDiags.joined(separator: " ; ")
                AppLogger.shared.log("WARN", "[单测图3·点击周边] 无法先定位点击目标 (\(msBefore)ms) \(diag)")
                await MainActor.run {
                    self.step3Feedback = StepTestFeedback(ok: false, summary: "无法定位第 2 步点击位置", detail: diag, elapsedMs: msBefore, previewImage: nil)
                    self.statusBanner = "无法定位点击位置，请改用「指定验收范围（ROI）」或确认图 2 在当前屏幕"
                    self.isBannerError = true
                }
                return
            }

            let snap = pre.snap
            let preMatch = pre.match
            let scale = snap.frame.scale
            let cx = (preMatch.targetPoint.x - snap.frame.origin.x) * scale
            let cy = (preMatch.targetPoint.y - snap.frame.origin.y) * scale
            let rw = 200.0 * scale
            let rh = 120.0 * scale
            let clickROI = CGRect(x: cx - rw / 2, y: cy - rh / 2, width: rw, height: rh)

            var bestMatch = TemplateMatcher.match(
                template: loadedSuccessTpl, in: snap.frame, roi: clickROI,
                baseScale: preMatch.effectiveScale / loadedSuccessTpl.scale,
                scaleFactors: TemplateMatcher.defaultROIScales,
                allowInvert: allowInvert
            )
            var calibratedScale: Double? = nil
            if (bestMatch == nil || bestMatch!.score < minScore), let successData {
                let altScale: Double = currentScale >= 1.5 ? 1.0 : 2.0
                if let altTpl = try? Self.loadTemplate(fromPNGData: successData, scale: altScale),
                   let altHit = TemplateMatcher.match(
                    template: altTpl, in: snap.frame, roi: clickROI,
                    baseScale: preMatch.effectiveScale / altTpl.scale,
                    scaleFactors: TemplateMatcher.defaultROIScales,
                    allowInvert: allowInvert
                   ),
                   altHit.score >= minScore,
                   bestMatch == nil || altHit.score > bestMatch!.score + 0.08 {
                    bestMatch = altHit
                    calibratedScale = altScale
                }
            }

            let ms = Self.elapsedMillis(since: started)
            let newCalibratedScale = calibratedScale
            let calibSuffix = newCalibratedScale.map { " · 已自动校准图 3 为 @\($0 == 1.0 ? "1x" : "2x")" } ?? ""
            let focus = clickROI.insetBy(dx: -40 * scale, dy: -30 * scale)

            if let hit = bestMatch {
                let passed = hit.score >= minScore
                let preview = Self.renderAnnotatedCrop(
                    frame: snap.frame, focusRect: focus,
                    anchorBox: preMatch.anchor.bbox, roiBox: clickROI, targetBox: hit.rect,
                    targetCrossPt: CGPoint(x: hit.rect.midX, y: hit.rect.midY)
                )
                let ptX = hit.rect.midX / scale + snap.frame.origin.x
                let ptY = hit.rect.midY / scale + snap.frame.origin.y
                let msg = String(format: "点击处200×120pt · 显示器 %u · 图3得分 %.2f（阈值 %.2f）· 坐标 (%.1f, %.1f) · 耗时 %dms%@",
                                 snap.displayID, hit.score, minScore, ptX, ptY, ms, calibSuffix)
                AppLogger.shared.log(passed ? "INFO" : "WARN", "[单测图3·点击周边] \(msg)")
                await MainActor.run {
                    let savedSuffix = self.applyCalibratedScales(success: newCalibratedScale)
                    self.step3Feedback = StepTestFeedback(
                        ok: passed,
                        summary: passed ? "点击处 200×120pt 内图 3 识别成功" : "图 3 得分低于阈值",
                        detail: msg,
                        elapsedMs: ms,
                        previewImage: preview
                    )
                    self.statusBanner = passed ? "第 3 步点击周边验收命中（\(ms)ms）\(savedSuffix)" : "图 3 未达阈值（得分 \(String(format: "%.2f", hit.score)) < \(String(format: "%.2f", minScore))）"
                    self.isBannerError = !passed
                }
            } else {
                let preview = Self.renderAnnotatedCrop(
                    frame: snap.frame, focusRect: focus,
                    anchorBox: preMatch.anchor.bbox, roiBox: clickROI, targetBox: nil, targetCrossPt: nil
                )
                let msg = "点击处200×120pt · 显示器 \(snap.displayID) · 区域内未找到图 3（耗时 \(ms)ms）"
                AppLogger.shared.log("WARN", "[单测图3·点击周边] \(msg)")
                await MainActor.run {
                    self.step3Feedback = StepTestFeedback(ok: false, summary: "点击处周围未命中图 3", detail: msg, elapsedMs: ms, previewImage: preview)
                    self.statusBanner = msg
                    self.isBannerError = true
                }
            }
        }
    }

    func runLocateTest() {
        if !screen.hasScreenCapturePermission() {
            requestScreenPermission()
            return
        }
        switch buildInMemorySpec() {
        case .failure(let err):
            statusBanner = err.localizedDescription
            isBannerError = true
        case .success(let spec):
            startBackgroundTest(label: "试识别(图1→图2)") { [self] delaySec in
                if delaySec > 0 { try await Task.sleep(for: .seconds(delaySec)) }
                try Task.checkCancellation()
                let recorder = self.failureRecorder
                let res = await self.engine.locate(
                    request: LocateRequest(spec: spec.name, timeoutMs: 4000, intervalMs: 150, stableFrames: 1),
                    spec: spec,
                    requestId: "ui-loc-\(Int(Date().timeIntervalSince1970))"
                ) { ctx in await recorder.record(ctx) }
                AppLogger.shared.log(res.ok ? "INFO" : "WARN", "[试识别] ok=\(res.ok) elapsed=\(res.elapsedMs)ms diag=\(res.diagnostic ?? res.error ?? "")")
                await MainActor.run {
                    self.lastTestResult = res
                    let calSuffix: String
                    if let cal = res.calibratedScales {
                        calSuffix = self.applyCalibratedScales(anchor: cal.anchor, target: cal.target, success: cal.success)
                    } else {
                        calSuffix = ""
                    }
                    self.statusBanner = res.ok ? "试识别命中（\(res.elapsedMs)ms）\(calSuffix)！" : "试识别未命中：\(res.error ?? "")"
                    self.isBannerError = !res.ok
                }
            }
        }
    }

    func runFullActTest() {
        if !screen.hasScreenCapturePermission() || !input.hasAccessibilityPermission() {
            requestAllPermissions()
            return
        }
        switch buildInMemorySpec() {
        case .failure(let err):
            statusBanner = err.localizedDescription
            isBannerError = true
        case .success(let spec):
            let restoreCursor = restoreCursorAfterTest
            let retries = enablePostVerify ? max(0, min(10, verifyMaxRetries)) : 0
            let totalTimeoutMs = min(120_000, max(12_000, (retries + 1) * (verifyTimeoutMs + verifyDelayMs + verifyRetryDelayMs + 3000)))
            startBackgroundTest(label: "完整测试(点击+图3验收)") { [self] delaySec in
                let waitSec = max(1, delaySec)
                try await Task.sleep(for: .seconds(waitSec))
                try Task.checkCancellation()
                let recorder = self.failureRecorder
                let reg = self.registry
                let res = await self.engine.act(
                    request: ActRequest(
                        spec: spec.name,
                        timeoutMs: totalTimeoutMs,
                        intervalMs: 150,
                        stableFrames: 2,
                        restoreCursor: restoreCursor,
                        maxActRetries: retries
                    ),
                    spec: spec,
                    requestId: "ui-act-\(Int(Date().timeIntervalSince1970))",
                    templateResolver: { p, s in try reg.resolveTemplate(at: p, scale: s) },
                    onProgress: { [weak self] msg in
                        AppLogger.shared.log("WARN", "[完整测试·重试] \(msg)")
                        Task { @MainActor [weak self] in
                            self?.statusBanner = msg
                            self?.isBannerError = false
                        }
                    }
                ) { ctx in await recorder.record(ctx) }
                AppLogger.shared.log(res.ok ? "INFO" : "WARN", "[完整测试] ok=\(res.ok) status=\(res.status.rawValue) attempts=\(res.attempts) elapsed=\(res.elapsedMs)ms diag=\(res.diagnostic ?? res.error ?? "")")
                await MainActor.run {
                    self.lastTestResult = res
                    let calSuffix: String
                    if let cal = res.calibratedScales {
                        calSuffix = self.applyCalibratedScales(anchor: cal.anchor, target: cal.target, success: cal.success)
                    } else {
                        calSuffix = ""
                    }
                    self.statusBanner = res.ok
                        ? "完整执行与验收通过（第 \(res.attempts) 次点击成功，\(res.elapsedMs)ms）\(calSuffix)！"
                        : "执行未通过：\(res.error ?? "")"
                    self.isBannerError = !res.ok
                }
            }
        }
    }

    private func startBackgroundTest(label: String, _ work: @escaping @Sendable (_ delaySeconds: Int) async throws -> Void) {
        runningTask?.cancel()
        let delaySec = testDelaySeconds
        isTesting = true
        statusBanner = delaySec > 0
            ? "将在 \(delaySec) 秒后执行「\(label)」，请切到目标窗口..."
            : "正在后台执行「\(label)」（界面保持响应）..."
        isBannerError = false
        AppLogger.shared.log("INFO", "开始 \(label)（延时 \(delaySec)s）")

        runningTask = Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try await work(delaySec)
                await MainActor.run { [weak self] in
                    self?.isTesting = false
                    self?.runningTask = nil
                }
            } catch is CancellationError {
                await MainActor.run { [weak self] in
                    self?.isTesting = false
                    self?.runningTask = nil
                }
            } catch {
                AppLogger.shared.log("ERROR", "\(label) 异常: \(error)")
                await MainActor.run { [weak self] in
                    self?.isTesting = false
                    self?.runningTask = nil
                    self?.statusBanner = "\(label) 异常：\(error)"
                    self?.isBannerError = true
                }
            }
        }
    }

    func openLogFile() {
        let url = AppLogger.shared.currentLogFileURL
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: url.path) {
            try? Data().write(to: url)
        }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    func copyLogs() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(logLines.joined(separator: "\n"), forType: .string)
        statusBanner = "已复制运行日志到剪贴板"
        isBannerError = false
    }

    nonisolated private static func elapsedMillis(since start: ContinuousClock.Instant) -> Int {
        let d = ContinuousClock.now - start
        let secs = Double(d.components.seconds) * 1000.0
        let attos = Double(d.components.attoseconds) / 1e15
        return max(0, Int((secs + attos).rounded()))
    }

    /// 裁剪实拍帧并在上面绘制锚点框（橙）、ROI 范围（蓝）、目标框+准星（绿）用于可视化核对。
    nonisolated private static func renderAnnotatedCrop(
        frame: ScreenFrame,
        focusRect rawFocus: CGRect,
        anchorBox: CGRect?,
        roiBox: CGRect?,
        targetBox: CGRect?,
        targetCrossPt: CGPoint?
    ) -> NSImage? {
        let bounds = CGRect(x: 0, y: 0, width: frame.width, height: frame.height)
        let clipped = rawFocus.intersection(bounds)
        guard !clipped.isNull, !clipped.isEmpty,
              let sub = frame.cropped(to: clipped) else { return nil }

        let w = sub.frame.width
        let h = sub.frame.height
        let data = Data(sub.frame.pixels)
        guard let provider = CGDataProvider(data: data as CFData) else { return nil }
        let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let baseImg = CGImage(
            width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4,
            space: cs, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        ) else { return nil }

        let nsImg = NSImage(size: NSSize(width: w, height: h))
        nsImg.lockFocus()
        defer { nsImg.unlockFocus() }

        if let cg = NSGraphicsContext.current?.cgContext {
            cg.draw(baseImg, in: CGRect(x: 0, y: 0, width: w, height: h))

            // NSGraphicsContext 默认原点在左下，把图像坐标 (左上原点) 转过来方便画框
            func toCG(_ r: CGRect) -> CGRect {
                let lx = r.minX - Double(sub.offsetX)
                let ly = r.minY - Double(sub.offsetY)
                return CGRect(x: lx, y: Double(h) - ly - r.height, width: r.width, height: r.height)
            }

            if let a = anchorBox {
                cg.setStrokeColor(NSColor.systemOrange.cgColor)
                cg.setLineWidth(max(2.0, frame.scale))
                cg.stroke(toCG(a))
            }
            if let r = roiBox {
                cg.setStrokeColor(NSColor.systemBlue.cgColor)
                cg.setLineWidth(max(2.0, frame.scale))
                cg.setLineDash(phase: 0, lengths: [6 * frame.scale, 4 * frame.scale])
                cg.stroke(toCG(r))
                cg.setLineDash(phase: 0, lengths: [])
            }
            if let t = targetBox {
                cg.setStrokeColor(NSColor.systemGreen.cgColor)
                cg.setLineWidth(max(2.5, frame.scale * 1.2))
                cg.stroke(toCG(t))
            }
            if let p = targetCrossPt {
                let lx = p.x - Double(sub.offsetX)
                let ly = Double(h) - (p.y - Double(sub.offsetY))
                let arm = 8.0 * frame.scale
                cg.setStrokeColor(NSColor.systemGreen.cgColor)
                cg.setLineWidth(max(1.5, frame.scale))
                cg.move(to: CGPoint(x: lx - arm, y: ly))
                cg.addLine(to: CGPoint(x: lx + arm, y: ly))
                cg.move(to: CGPoint(x: lx, y: ly - arm))
                cg.addLine(to: CGPoint(x: lx, y: ly + arm))
                cg.strokePath()
            }
        }
        return nsImg
    }

    func copyCurlCommand() {
        let escapedName = ruleName.trimmingCharacters(in: .whitespacesAndNewlines)
        let authPart = authRequired ? " -H \"Authorization: Bearer $(cat ~/.config/visual-anchor/token)\"" : ""
        let cmd = "curl -sS -X POST http://127.0.0.1:\(port)/v1/act\(authPart) -H \"Content-Type: application/json\" -d '{\"spec\":\"\(escapedName)\"}'"
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(cmd, forType: .string)
        statusBanner = "已复制 API 调用命令到剪贴板"
        isBannerError = false
    }

    // MARK: - 图像辅助

    nonisolated private static func loadTemplate(fromPNGData data: Data, scale: Double) throws -> TemplateImage {
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("va-tpl-\(UUID().uuidString).png")
        try data.write(to: tmp)
        defer { try? FileManager.default.removeItem(at: tmp) }
        return try TemplateImage.loadPNG(at: tmp.path, scale: scale)
    }

    nonisolated private static func normalizeToPNG(_ rawData: Data) -> Data? {
        guard let rep = NSBitmapImageRep(data: rawData) else {
            guard let img = NSImage(data: rawData),
                  let tiff = img.tiffRepresentation,
                  let fallbackRep = NSBitmapImageRep(data: tiff) else { return nil }
            return fallbackRep.representation(using: .png, properties: [:])
        }
        return rep.representation(using: .png, properties: [:])
    }
}

// MARK: - 主配置窗口视图

struct ConfigWindowView: View {
    @ObservedObject var model: ConfigWorkbenchModel

    init(model: ConfigWorkbenchModel) {
        self.model = model
    }

    public var body: some View {
        HStack(spacing: 0) {
            sidebar
                .frame(width: 245)
                .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            workspace
        }
        .frame(minWidth: 940, minHeight: 680)
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text("VisualAnchor 常驻服务")
                    .font(.headline)
                Text("监听 127.0.0.1:\(String(model.port))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HStack(spacing: 6) {
                    Button {
                        model.requestScreenPermission()
                    } label: {
                        Text(model.screenGranted ? "录屏已授权" : "录屏未授权")
                            .font(.caption2)
                            .padding(.horizontal, 6).padding(.vertical, 3)
                            .background(model.screenGranted ? Color.green.opacity(0.16) : Color.orange.opacity(0.20))
                            .cornerRadius(4)
                    }
                    .buttonStyle(.plain)
                    .help("点击向系统申请屏幕录制权限并打开隐私设置")

                    Button {
                        model.requestAXPermission()
                    } label: {
                        Text(model.axGranted ? "辅助功能已授权" : "辅助功能未授权")
                            .font(.caption2)
                            .padding(.horizontal, 6).padding(.vertical, 3)
                            .background(model.axGranted ? Color.green.opacity(0.16) : Color.orange.opacity(0.20))
                            .cornerRadius(4)
                    }
                    .buttonStyle(.plain)
                    .help("点击向系统申请辅助功能权限并打开隐私设置")
                }

                if !model.screenGranted || !model.axGranted {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Button("唤起授权") {
                                model.requestAllPermissions()
                            }
                            .controlSize(.mini)
                            .buttonStyle(.borderedProminent)

                            Button("打开隐私设置") {
                                model.openPrivacySettings()
                            }
                            .controlSize(.mini)
                            .buttonStyle(.bordered)
                        }
                        HStack(spacing: 6) {
                            Button("定位 App") {
                                model.revealAppInFinder()
                            }
                            .controlSize(.mini)
                            .buttonStyle(.bordered)

                            Button("重启生效") {
                                model.restartToApplyPermissions()
                            }
                            .controlSize(.mini)
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)

            HStack {
                Text("规则列表 (\(model.specs.count))")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button("+ 新建") {
                    model.createNewRule()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 14)

            List(selection: Binding(
                get: { model.selectedFile },
                set: { val in
                    if let val { model.loadSpec(file: val) }
                }
            )) {
                ForEach(model.specs, id: \.file) { item in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.name)
                            .font(.system(.body, weight: .medium))
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            Text(item.anchorMode == .template ? "模板锚点" : "色块锚点")
                            if item.hasSecondary { Text("· 二次图") }
                            if item.hasPostVerify { Text("· 图3验收") }
                        }
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                    .tag(item.file)
                }
            }
            .listStyle(.sidebar)

            HStack(spacing: 8) {
                Button("复制 API 调用") {
                    model.copyCurlCommand()
                }
                .controlSize(.small)
                Spacer()
                if model.isEditingExisting {
                    Button("删除") {
                        model.deleteSelectedRule()
                    }
                    .controlSize(.small)
                    .foregroundStyle(.red)
                }
            }
            .padding(12)
        }
    }

    private var workspace: some View {
        VStack(spacing: 0) {
            // 顶部操作栏
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("三图配置工作台（图 1 锚点 → ROI 找图 2 → 图 3 成功验收）")
                        .font(.headline)
                    Text("拖拽、选文件或粘贴截图即可完成配置，保存后实时热生效")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()

                Picker("延时", selection: $model.testDelaySeconds) {
                    Text("立即").tag(0)
                    Text("2秒").tag(2)
                    Text("3秒").tag(3)
                }
                .pickerStyle(.segmented)
                .frame(width: 132)
                .help("点击测试后等待几秒再截屏，方便切到目标应用窗口")

                Toggle("点击后复位鼠标", isOn: $model.restoreCursorAfterTest)
                    .font(.caption)
                    .help("关闭时完整测试会把系统鼠标真实移动并停留在目标上；开启则点击后移回原位")

                if model.isTesting {
                    Button("取消测试") {
                        model.cancelRunningTest()
                    }
                    .buttonStyle(.bordered)
                }

                Button("试识别 (只看不点)") {
                    model.runLocateTest()
                }
                .disabled(model.isTesting)

                Button("执行完整测试") {
                    model.runFullActTest()
                }
                .disabled(model.isTesting)

                Button("保存并生效") {
                    model.saveCurrentRule()
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.isTesting)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(Color(nsColor: .windowBackgroundColor))

            if let banner = model.statusBanner {
                HStack {
                    Text(banner)
                        .font(.caption)
                        .foregroundStyle(model.isBannerError ? .red : .primary)
                    Spacer()
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 6)
                .background(model.isBannerError ? Color.red.opacity(0.08) : Color.accentColor.opacity(0.08))
            }

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    basicSection
                    step1Section
                    step2Section
                    step3Section
                    if let res = model.lastTestResult {
                        resultSection(res)
                    }
                    logSection
                }
                .padding(18)
            }
        }
    }

    private var basicSection: some View {
        GroupBox("规则标识") {
            HStack(spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("API 调用名称 (spec)").font(.caption).foregroundStyle(.secondary)
                    TextField("例如 deploy-sync", text: $model.ruleName)
                        .textFieldStyle(.roundedBorder)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("保存文件名 (.json)").font(.caption).foregroundStyle(.secondary)
                    TextField("例如 deploy-sync", text: $model.fileSlug)
                        .textFieldStyle(.roundedBorder)
                        .disabled(model.isEditingExisting)
                }
            }
            .padding(8)
        }
    }

    private var step1Section: some View {
        GroupBox("第 1 步：标定锚点图标（图 1）") {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 16) {
                    ImageDropWell(
                        title: "图 1 · 锚点截图",
                        subtitle: "拖入、选文件或点此粘贴",
                        slot: model.anchorSlot,
                        onDropOrPickData: { model.importImage(data: $0, into: 1) },
                        onChangeScale: { model.updateSlotScale(slotIndex: 1, newScale: $0) }
                    )
                    .frame(width: 240)

                    VStack(alignment: .leading, spacing: 10) {
                        if let analysis = model.anchorSlot.analysis {
                            Text(analysis.summary)
                                .font(.caption)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.secondary.opacity(0.08))
                                .cornerRadius(6)
                        } else {
                            Text("放入图 1 后会自动识别 @1x/@2x 分辨率、逻辑尺寸与颜色特征。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }

                        Picker("锚点识别方式", selection: $model.anchorMode) {
                            Text("模板匹配（通用，支持黑白/复杂图标）").tag(AnchorMode.template)
                            Text("颜色 + 形状（极速，适合纯色品牌徽标）").tag(AnchorMode.color)
                        }
                        .pickerStyle(.radioGroup)

                        if model.anchorMode == .template {
                            HStack {
                                Text(String(format: "最低相似度: %.2f", model.anchorMinScore))
                                    .font(.caption)
                                    .frame(width: 110, alignment: .leading)
                                Slider(value: $model.anchorMinScore, in: 0.50...0.95, step: 0.02)
                                Toggle("允许反色", isOn: $model.anchorAllowInvert)
                                    .font(.caption)
                            }
                        }

                        HStack(spacing: 8) {
                            Button("单独测试图 1") {
                                model.testStep1Only()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(model.isTesting)

                            Text("无需图 2/图 3，立即验证屏幕上能否找到图 1")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.top, 4)
                }

                if let fb = model.step1Feedback {
                    stepFeedbackView(fb)
                }
            }
            .padding(8)
        }
    }

    private var step2Section: some View {
        GroupBox("第 2 步：二次检测范围（相对图 1 的 ROI）与目标图标（图 2）") {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .top, spacing: 16) {
                    ROIPickerCanvas(
                        anchorImage: model.anchorSlot.preview,
                        anchorSizePt: CGSize(
                            width: model.anchorSlot.analysis?.logicalWidth ?? 28,
                            height: model.anchorSlot.analysis?.logicalHeight ?? 28
                        ),
                        roiLeft: $model.roiLeft,
                        roiTop: $model.roiTop,
                        roiWidth: $model.roiWidth,
                        roiHeight: $model.roiHeight
                    )
                    .frame(height: 230)

                    VStack(alignment: .leading, spacing: 8) {
                        Text("快捷位置预设").font(.caption.weight(.semibold))
                        HStack(spacing: 6) {
                            Button("右侧") { model.applyROIPreset("right") }.controlSize(.small)
                            Button("左侧") { model.applyROIPreset("left") }.controlSize(.small)
                            Button("下方") { model.applyROIPreset("below") }.controlSize(.small)
                            Button("四周") { model.applyROIPreset("around") }.controlSize(.small)
                        }

                        Divider().padding(.vertical, 2)

                        Text("精确范围 (逻辑点 pt，相对图 1 左上角)").font(.caption.weight(.semibold))
                        Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 6) {
                            GridRow {
                                Text("左偏移 X").font(.caption).foregroundStyle(.secondary)
                                TextField("X", value: $model.roiLeft, format: .number.precision(.fractionLength(0)))
                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                Text("上偏移 Y").font(.caption).foregroundStyle(.secondary)
                                TextField("Y", value: $model.roiTop, format: .number.precision(.fractionLength(0)))
                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                            }
                            GridRow {
                                Text("区域宽 W").font(.caption).foregroundStyle(.secondary)
                                TextField("W", value: $model.roiWidth, format: .number.precision(.fractionLength(0)))
                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                Text("区域高 H").font(.caption).foregroundStyle(.secondary)
                                TextField("H", value: $model.roiHeight, format: .number.precision(.fractionLength(0)))
                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                            }
                        }
                        Text("提示：直接拖动左侧虚线框移动搜索范围，拖动右下角蓝点缩放大小。")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .frame(width: 280)
                }

                Divider()

                HStack(alignment: .top, spacing: 16) {
                    ImageDropWell(
                        title: "图 2 · 要点击的目标图标",
                        subtitle: "拖入、选文件或点此粘贴",
                        slot: model.targetSlot,
                        onDropOrPickData: { model.importImage(data: $0, into: 2) },
                        onChangeScale: { model.updateSlotScale(slotIndex: 2, newScale: $0) }
                    )
                    .frame(width: 240)

                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text(String(format: "匹配阈值: %.2f", model.targetMinScore))
                                .font(.caption)
                                .frame(width: 100, alignment: .leading)
                            Slider(value: $model.targetMinScore, in: 0.50...0.95, step: 0.02)
                            Toggle("允许深浅反色", isOn: $model.targetAllowInvert)
                                .font(.caption)
                        }
                        HStack(spacing: 12) {
                            Text("点击微调偏移 (pt)").font(.caption).foregroundStyle(.secondary)
                            Text("X").font(.caption)
                            TextField("0", value: $model.targetOffsetX, format: .number.precision(.fractionLength(0)))
                                .textFieldStyle(.roundedBorder).frame(width: 60)
                            Text("Y").font(.caption)
                            TextField("0", value: $model.targetOffsetY, format: .number.precision(.fractionLength(0)))
                                .textFieldStyle(.roundedBorder).frame(width: 60)
                        }

                        HStack(spacing: 8) {
                            Button("测试 图1→ROI→图2") {
                                model.testStep2Pipeline()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(model.isTesting)

                            Button("全屏单测图 2") {
                                model.testStep2FullScreenOnly()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(model.isTesting)
                        }
                    }
                    .padding(.top, 6)
                }

                if let fb = model.step2Feedback {
                    stepFeedbackView(fb)
                }
            }
            .padding(8)
        }
    }

    private var step3Section: some View {
        GroupBox("第 3 步：点击后的成功验收（图 3）") {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Toggle("点击后必须完成成功验收才返回", isOn: $model.enablePostVerify)
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    if model.enablePostVerify {
                        Picker("验收方式", selection: $model.postVerifyKind) {
                            Text("识别成功图标（图 3）").tag(PostVerifyConfig.Kind.successTemplate)
                            Text("点击处画面发生变化").tag(PostVerifyConfig.Kind.pixelChange)
                            Text("原目标图标消失").tag(PostVerifyConfig.Kind.targetDisappeared)
                        }
                        .frame(width: 280)
                    }
                }

                if model.enablePostVerify {
                    if model.postVerifyKind == .successTemplate {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack(spacing: 12) {
                                Text("验收搜索范围").font(.caption.weight(.semibold))
                                Picker("", selection: $model.successUseROI) {
                                    Text("指定验收范围（相对图 1 的 ROI）").tag(true)
                                    Text("点击处周围 200×120pt").tag(false)
                                }
                                .pickerStyle(.segmented)
                                .labelsHidden()
                                .frame(maxWidth: 420)
                                Spacer()
                            }

                            if model.successUseROI {
                                HStack(alignment: .top, spacing: 16) {
                                    ROIPickerCanvas(
                                        anchorImage: model.anchorSlot.preview,
                                        anchorSizePt: CGSize(
                                            width: model.anchorSlot.analysis?.logicalWidth ?? 28,
                                            height: model.anchorSlot.analysis?.logicalHeight ?? 28
                                        ),
                                        roiLeft: $model.successRoiLeft,
                                        roiTop: $model.successRoiTop,
                                        roiWidth: $model.successRoiWidth,
                                        roiHeight: $model.successRoiHeight,
                                        roiLabel: "验收范围 (图3)",
                                        roiColor: .green
                                    )
                                    .frame(height: 210)

                                    VStack(alignment: .leading, spacing: 8) {
                                        Text("快捷位置预设").font(.caption.weight(.semibold))
                                        HStack(spacing: 6) {
                                            Button("同第2步") { model.applySuccessROIPreset("sameAsStep2") }.controlSize(.small)
                                            Button("右侧") { model.applySuccessROIPreset("right") }.controlSize(.small)
                                            Button("左侧") { model.applySuccessROIPreset("left") }.controlSize(.small)
                                            Button("下方") { model.applySuccessROIPreset("below") }.controlSize(.small)
                                            Button("四周") { model.applySuccessROIPreset("around") }.controlSize(.small)
                                        }

                                        Divider().padding(.vertical, 2)

                                        Text("精确范围 (逻辑点 pt，相对图 1 左上角)").font(.caption.weight(.semibold))
                                        Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 6) {
                                            GridRow {
                                                Text("左偏移 X").font(.caption).foregroundStyle(.secondary)
                                                TextField("X", value: $model.successRoiLeft, format: .number.precision(.fractionLength(0)))
                                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                                Text("上偏移 Y").font(.caption).foregroundStyle(.secondary)
                                                TextField("Y", value: $model.successRoiTop, format: .number.precision(.fractionLength(0)))
                                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                            }
                                            GridRow {
                                                Text("区域宽 W").font(.caption).foregroundStyle(.secondary)
                                                TextField("W", value: $model.successRoiWidth, format: .number.precision(.fractionLength(0)))
                                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                                Text("区域高 H").font(.caption).foregroundStyle(.secondary)
                                                TextField("H", value: $model.successRoiHeight, format: .number.precision(.fractionLength(0)))
                                                    .textFieldStyle(.roundedBorder).frame(width: 72)
                                            }
                                        }
                                        Text("提示：直接拖动左侧绿色虚线框移动验收范围，拖动右下角绿点缩放大小。")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    .frame(width: 300)
                                }

                                Divider()
                            }

                            HStack(alignment: .top, spacing: 16) {
                                ImageDropWell(
                                    title: "图 3 · 成功状态图标",
                                    subtitle: "拖入、选文件或点此粘贴",
                                    slot: model.successSlot,
                                    onDropOrPickData: { model.importImage(data: $0, into: 3) },
                                    onChangeScale: { model.updateSlotScale(slotIndex: 3, newScale: $0) }
                                )
                                .frame(width: 240)

                                VStack(alignment: .leading, spacing: 10) {
                                    HStack {
                                        Text(String(format: "成功阈值: %.2f", model.successMinScore))
                                            .font(.caption)
                                            .frame(width: 100, alignment: .leading)
                                        Slider(value: $model.successMinScore, in: 0.50...0.95, step: 0.02)
                                        Toggle("允许反色", isOn: $model.successAllowInvert)
                                            .font(.caption)
                                    }
                                    postVerifyTimingAndRetryControls
                                    HStack(spacing: 8) {
                                        Button(model.successUseROI ? "测试 图1→ROI→图3" : "点击周边单测图 3") {
                                            model.testStep3Only(fullScreen: false)
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .disabled(model.isTesting)

                                        Button("全屏单测图 3") {
                                            model.testStep3Only(fullScreen: true)
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .disabled(model.isTesting)
                                    }
                                }
                                .padding(.top, 4)
                            }
                        }
                    } else {
                        postVerifyTimingAndRetryControls
                    }

                    Divider()

                    VStack(alignment: .leading, spacing: 8) {
                        Text("组合兜底条件（满足主条件 OR 以下任意一项，即立即判定成功）")
                            .font(.caption.weight(.semibold))

                        if model.postVerifyKind != .targetDisappeared {
                            Toggle("或：点击后原目标（图 2）消失也算成功", isOn: $model.alsoPassIfTargetDisappeared)
                                .font(.caption)
                        }

                        Toggle("或：指定某张图消失也算成功（自定义消失图）", isOn: $model.enableDisappearTemplate)
                            .font(.caption)

                        if model.enableDisappearTemplate {
                            HStack(alignment: .top, spacing: 16) {
                                ImageDropWell(
                                    title: "消失判定图 · 消失即成功",
                                    subtitle: "拖入、选文件或点此粘贴",
                                    slot: model.disappearSlot,
                                    onDropOrPickData: { model.importImage(data: $0, into: 4) },
                                    onChangeScale: { model.updateSlotScale(slotIndex: 4, newScale: $0) }
                                )
                                .frame(width: 240)

                                VStack(alignment: .leading, spacing: 8) {
                                    HStack {
                                        Text(String(format: "消失前匹配阈值: %.2f", model.disappearMinScore))
                                            .font(.caption)
                                            .frame(width: 120, alignment: .leading)
                                        Slider(value: $model.disappearMinScore, in: 0.50...0.90, step: 0.02)
                                        Toggle("允许反色", isOn: $model.disappearAllowInvert)
                                            .font(.caption)
                                    }
                                    Text("默认沿用第 3 步验收范围（或第 2 步 ROI）检测；只要连续两帧确认该图从画面消失，即刻算作本次执行成功。")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.top, 4)
                            }
                        }
                    }

                    if let fb = model.step3Feedback {
                        stepFeedbackView(fb)
                    }
                }
            }
            .padding(8)
        }
    }

    private var postVerifyTimingAndRetryControls: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Text("点击后等待 (ms)").font(.caption).foregroundStyle(.secondary)
                TextField("120", value: $model.verifyDelayMs, format: .number)
                    .textFieldStyle(.roundedBorder).frame(width: 64)
                Text("单轮超时 (ms)").font(.caption).foregroundStyle(.secondary)
                TextField("2500", value: $model.verifyTimeoutMs, format: .number)
                    .textFieldStyle(.roundedBorder).frame(width: 68)
                Text("盯帧间隔 (ms)").font(.caption).foregroundStyle(.secondary)
                TextField("80", value: $model.verifyIntervalMs, format: .number)
                    .textFieldStyle(.roundedBorder).frame(width: 58)
            }
            HStack(spacing: 12) {
                Text("失败重点击次数").font(.caption).foregroundStyle(.secondary)
                Stepper(value: $model.verifyMaxRetries, in: 0...10) {
                    Text("\(model.verifyMaxRetries) 次（共最多点 \(model.verifyMaxRetries + 1) 次）")
                        .font(.caption)
                        .monospacedDigit()
                }
                Text("重点击间隔 (ms)").font(.caption).foregroundStyle(.secondary)
                TextField("300", value: $model.verifyRetryDelayMs, format: .number)
                    .textFieldStyle(.roundedBorder).frame(width: 64)
            }
            Text("局部高频盯帧约 10~15 FPS，调低「点击后等待」与「盯帧间隔」即可捕捉一闪而过的成功状态。")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    private func stepFeedbackView(_ fb: StepTestFeedback) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(fb.summary)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(fb.ok ? Color.green : Color.red)
                    Text("(\(fb.elapsedMs)ms)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Text(fb.detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            Spacer()
            if let img = fb.previewImage {
                Image(nsImage: img)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: 260, maxHeight: 120)
                    .cornerRadius(6)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.3), lineWidth: 1))
            }
        }
        .padding(8)
        .background(fb.ok ? Color.green.opacity(0.06) : Color.red.opacity(0.06))
        .cornerRadius(6)
    }

    private var logSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("实时运行日志（\(AppLogger.shared.currentLogFileURL.lastPathComponent)）")
                        .font(.caption.weight(.semibold))
                    Spacer()
                    Button("打开日志文件") { model.openLogFile() }.controlSize(.mini)
                    Button("复制") { model.copyLogs() }.controlSize(.mini)
                    Button("清空") { AppLogger.shared.clearMemory() }.controlSize(.mini)
                }

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if model.logLines.isEmpty {
                            Text("暂无日志")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(Array(model.logLines.suffix(80).enumerated()), id: \.offset) { _, line in
                                Text(line)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(line.contains("[ERROR]") ? Color.red : (line.contains("[WARN]") ? Color.orange : Color.primary))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                        }
                    }
                    .padding(6)
                }
                .frame(height: 140)
                .background(Color(nsColor: .textBackgroundColor))
                .cornerRadius(6)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.2), lineWidth: 1))
            }
            .padding(6)
        }
    }

    private func resultSection(_ res: ActionResponse) -> some View {
        GroupBox("实测结果（\(res.ok ? "成功" : "失败") · \(res.elapsedMs)ms）") {
            VStack(alignment: .leading, spacing: 6) {
                if let m = res.match {
                    Text(String(format: "命中显示器 %u · 全局坐标 (%.1f, %.1f) · 尝试 %d 次", m.displayId, m.targetPoint.x, m.targetPoint.y, res.attempts))
                        .font(.caption.weight(.medium))
                    HStack(spacing: 12) {
                        if let s = m.secondaryScore { Text(String(format: "图 2 匹配得分: %.2f", s)) }
                        if let pv = res.postVerifyScore { Text(String(format: "图 3 验收得分: %.2f", pv)) }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                if let diag = res.diagnostic {
                    Text("诊断：\(diag)")
                        .font(.caption)
                        .textSelection(.enabled)
                }
                if let err = res.error {
                    Text("错误：\(err)")
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                if let dump = res.failureDumpPath {
                    Text("失败留档：\(dump)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(8)
        }
    }
}

// MARK: - 通用图片拖放 / 文件选择 / 剪贴板粘贴组件

private struct ImageDropWell: View {
    let title: String
    let subtitle: String
    let slot: IconSlotData
    let onDropOrPickData: (Data) -> Void
    let onChangeScale: (Double) -> Void

    @State private var isTargeted = false

    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                    .foregroundStyle(isTargeted ? Color.accentColor : Color.secondary.opacity(0.45))
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill(isTargeted ? Color.accentColor.opacity(0.08) : Color.secondary.opacity(0.05))
                    )

                if let img = slot.preview {
                    VStack(spacing: 4) {
                        Image(nsImage: img)
                            .resizable()
                            .interpolation(.none)
                            .aspectRatio(contentMode: .fit)
                            .frame(maxWidth: 96, maxHeight: 72)
                        if let a = slot.analysis {
                            Text(String(format: "%.0f×%.0fpt (%dx%dpx)", a.logicalWidth, a.logicalHeight, a.pixelWidth, a.pixelHeight))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(6)
                } else {
                    VStack(spacing: 4) {
                        Text(title).font(.caption.weight(.semibold))
                        Text(subtitle).font(.caption2).foregroundStyle(.secondary)
                    }
                    .padding(8)
                }
            }
            .frame(height: 108)
            .onDrop(of: [.fileURL, .png, .tiff, .image], isTargeted: $isTargeted) { providers in
                handleDrop(providers)
            }

            HStack(spacing: 6) {
                Button("选图") { pickFile() }.controlSize(.mini)
                Button("粘贴") { pasteFromClipboard() }.controlSize(.mini)
                Spacer()
                Picker("", selection: Binding(
                    get: { slot.scale },
                    set: { onChangeScale($0) }
                )) {
                    Text("@1x").tag(1.0)
                    Text("@1.5x").tag(1.5)
                    Text("@2x").tag(2.0)
                    Text("@3x").tag(3.0)
                }
                .labelsHidden()
                .controlSize(.mini)
                .frame(width: 68)
            }
        }
    }

    private func pickFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.png, .jpeg, .tiff, .image]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        if panel.runModal() == .OK, let url = panel.url, let data = try? Data(contentsOf: url) {
            onDropOrPickData(data)
        }
    }

    private func pasteFromClipboard() {
        let pb = NSPasteboard.general
        if let data = pb.data(forType: .png)
            ?? pb.data(forType: .tiff)
            ?? pb.data(forType: NSPasteboard.PasteboardType("public.jpeg")) {
            onDropOrPickData(data)
            return
        }
        if let image = NSImage(pasteboard: pb), let tiff = image.tiffRepresentation {
            onDropOrPickData(tiff)
            return
        }
        if let urls = pb.readObjects(forClasses: [NSURL.self]) as? [URL],
           let first = urls.first,
           let data = try? Data(contentsOf: first) {
            onDropOrPickData(data)
            return
        }
        AppLogger.shared.log("WARN", "剪贴板未检测到图片或图片文件")
    }

    private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
        guard let provider = providers.first else { return false }
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                let url: URL?
                if let d = item as? Data {
                    url = URL(dataRepresentation: d, relativeTo: nil)
                } else {
                    url = item as? URL
                }
                if let url, let data = try? Data(contentsOf: url) {
                    Task { @MainActor in onDropOrPickData(data) }
                }
            }
            return true
        }
        for typeId in [UTType.png.identifier, UTType.tiff.identifier, UTType.image.identifier] {
            if provider.hasItemConformingToTypeIdentifier(typeId) {
                provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, _ in
                    if let data {
                        Task { @MainActor in onDropOrPickData(data) }
                    }
                }
                return true
            }
        }
        return false
    }
}

// MARK: - 交互式 ROI 拖拽画布

private struct ROIPickerCanvas: View {
    let anchorImage: NSImage?
    let anchorSizePt: CGSize
    @Binding var roiLeft: Double
    @Binding var roiTop: Double
    @Binding var roiWidth: Double
    @Binding var roiHeight: Double
    var roiLabel: String = "二次检测范围 (图2)"
    var roiColor: Color = .accentColor

    @State private var dragStartLeft: Double? = nil
    @State private var dragStartTop: Double? = nil
    @State private var resizeStartW: Double? = nil
    @State private var resizeStartH: Double? = nil

    // 画布比例尺：1pt = 0.55px 视图坐标，锚点放在靠左偏中，覆盖 [-220..420] x [-140..240]
    private let pxPerPt: CGFloat = 0.58

    var body: some View {
        GeometryReader { geo in
            let anchorOrigin = CGPoint(x: geo.size.width * 0.30, y: geo.size.height * 0.42)
            let aw = max(14, CGFloat(anchorSizePt.width) * pxPerPt)
            let ah = max(14, CGFloat(anchorSizePt.height) * pxPerPt)

            let rx = anchorOrigin.x + CGFloat(roiLeft) * pxPerPt
            let ry = anchorOrigin.y + CGFloat(roiTop) * pxPerPt
            let rw = max(16, CGFloat(roiWidth) * pxPerPt)
            let rh = max(16, CGFloat(roiHeight) * pxPerPt)

            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color(nsColor: .textBackgroundColor))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(Color.secondary.opacity(0.25), lineWidth: 1)
                    )

                // 参考十字坐标线（锚点左上角为原点 (0,0)）
                Path { p in
                    p.move(to: CGPoint(x: 0, y: anchorOrigin.y))
                    p.addLine(to: CGPoint(x: geo.size.width, y: anchorOrigin.y))
                    p.move(to: CGPoint(x: anchorOrigin.x, y: 0))
                    p.addLine(to: CGPoint(x: anchorOrigin.x, y: geo.size.height))
                }
                .stroke(Color.secondary.opacity(0.18), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))

                // 图 1 锚点占位/预览
                Group {
                    if let anchorImage {
                        Image(nsImage: anchorImage)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                    } else {
                        RoundedRectangle(cornerRadius: 4)
                            .fill(Color.orange.opacity(0.75))
                    }
                }
                .frame(width: aw, height: ah)
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color.orange, lineWidth: 1.5))
                .position(x: anchorOrigin.x + aw / 2, y: anchorOrigin.y + ah / 2)

                Text("图1 锚点")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.orange)
                    .position(x: anchorOrigin.x + aw / 2, y: anchorOrigin.y - 10)

                // 可拖拽移动的 ROI 矩形
                ZStack(alignment: .bottomTrailing) {
                    Rectangle()
                        .fill(roiColor.opacity(0.14))
                        .overlay(
                            Rectangle()
                                .stroke(roiColor, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3]))
                        )
                        .overlay(alignment: .topLeading) {
                            Text(roiLabel)
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(roiColor)
                                .padding(3)
                        }
                        .gesture(
                            DragGesture()
                                .onChanged { value in
                                    if dragStartLeft == nil {
                                        dragStartLeft = roiLeft
                                        dragStartTop = roiTop
                                    }
                                    let baseL = dragStartLeft ?? roiLeft
                                    let baseT = dragStartTop ?? roiTop
                                    roiLeft = (baseL + Double(value.translation.width / pxPerPt)).rounded()
                                    roiTop = (baseT + Double(value.translation.height / pxPerPt)).rounded()
                                }
                                .onEnded { _ in
                                    dragStartLeft = nil
                                    dragStartTop = nil
                                }
                        )

                    // 右下角缩放手柄
                    Rectangle()
                        .fill(roiColor)
                        .frame(width: 11, height: 11)
                        .cornerRadius(2)
                        .offset(x: 4, y: 4)
                        .gesture(
                            DragGesture()
                                .onChanged { value in
                                    if resizeStartW == nil {
                                        resizeStartW = roiWidth
                                        resizeStartH = roiHeight
                                    }
                                    let baseW = resizeStartW ?? roiWidth
                                    let baseH = resizeStartH ?? roiHeight
                                    roiWidth = max(24, (baseW + Double(value.translation.width / pxPerPt)).rounded())
                                    roiHeight = max(24, (baseH + Double(value.translation.height / pxPerPt)).rounded())
                                }
                                .onEnded { _ in
                                    resizeStartW = nil
                                    resizeStartH = nil
                                }
                        )
                }
                .frame(width: rw, height: rh)
                .position(x: rx + rw / 2, y: ry + rh / 2)
            }
            .clipped()
        }
    }
}
