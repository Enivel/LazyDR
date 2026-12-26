import Foundation
import AppKit
import SwiftUI
import VisualAnchorCore
import VisualAnchorServer

struct AppConfig {
    var port: UInt16 = 17320
    var specsDir: URL
    var failureDir: URL
    var token: String?
    var headless: Bool = false
    var openUI: Bool = false

    static func parse() -> AppConfig {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser

        var port: UInt16 = 17320
        var specsDir: URL? = nil
        var failureDir = home.appendingPathComponent("Library/Logs/VisualAnchor/failures", isDirectory: true)
        var token: String? = nil
        var tokenFile: URL? = home.appendingPathComponent(".config/visual-anchor/token")
        var headless = false
        var openUI: Bool? = nil
        var background = false

        var it = CommandLine.arguments.dropFirst().makeIterator()
        while let arg = it.next() {
            switch arg {
            case "--port":
                if let raw = it.next(), let p = UInt16(raw) { port = p }
            case "--specs-dir":
                if let raw = it.next() { specsDir = URL(fileURLWithPath: raw, isDirectory: true) }
            case "--failure-dir":
                if let raw = it.next() { failureDir = URL(fileURLWithPath: raw, isDirectory: true) }
            case "--token":
                token = it.next()
            case "--token-file":
                if let raw = it.next() { tokenFile = URL(fileURLWithPath: raw) }
            case "--headless":
                headless = true
            case "--open-ui":
                openUI = true
            case "--background":
                background = true
            default:
                break
            }
        }

        if token == nil, let tf = tokenFile, fm.fileExists(atPath: tf.path),
           let raw = try? String(contentsOf: tf, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { token = trimmed }
        }

        // 未显式传 --specs-dir 时使用可写的 Application Support 目录（不改写 .app 包内部，避免破坏签名导致掉权限）
        if specsDir == nil {
            let appSupportRoot = home.appendingPathComponent("Library/Application Support/VisualAnchor", isDirectory: true)
            let userSpecs = appSupportRoot.appendingPathComponent("specs", isDirectory: true)
            if !fm.fileExists(atPath: userSpecs.path) {
                try? fm.createDirectory(at: appSupportRoot, withIntermediateDirectories: true)
                if let bundleSpecs = Bundle.main.resourceURL?.appendingPathComponent("specs", isDirectory: true),
                   fm.fileExists(atPath: bundleSpecs.path) {
                    try? fm.copyItem(at: bundleSpecs, to: userSpecs)
                } else {
                    try? fm.createDirectory(at: userSpecs, withIntermediateDirectories: true)
                }
                if let bundleFixtures = Bundle.main.resourceURL?.appendingPathComponent("fixtures", isDirectory: true),
                   fm.fileExists(atPath: bundleFixtures.path) {
                    let userFixtures = appSupportRoot.appendingPathComponent("fixtures", isDirectory: true)
                    if !fm.fileExists(atPath: userFixtures.path) {
                        try? fm.copyItem(at: bundleFixtures, to: userFixtures)
                    }
                }
            }
            specsDir = userSpecs
        }

        // 直接双击 .app 打开时默认弹出三图配置窗口；LaunchAgent 用 --background 启动则静默常驻菜单栏
        let shouldOpenUI = openUI ?? (!headless && !background)

        return AppConfig(
            port: port,
            specsDir: specsDir!.standardizedFileURL,
            failureDir: failureDir.standardizedFileURL,
            token: token,
            headless: headless,
            openUI: shouldOpenUI
        )
    }
}

@MainActor
final class MenuBarController: NSObject, NSWindowDelegate {
    private let config: AppConfig
    private let server: HTTPServer
    private let registry: SpecRegistry
    private let engine: ActionEngine
    private let screen: MacScreenProvider
    private let input: MacInputInjector
    private let failureRecorder: FailureRecorder

    private var statusItem: NSStatusItem?
    private var stateMenuItem: NSMenuItem?
    private var endpointMenuItem: NSMenuItem?
    private var screenPermMenuItem: NSMenuItem?
    private var axPermMenuItem: NSMenuItem?
    private var specsMenuItem: NSMenuItem?
    private var boundPort: UInt16 = 0

    private var configWindow: NSWindow?
    private var workbenchModel: ConfigWorkbenchModel?

    init(
        config: AppConfig,
        server: HTTPServer,
        registry: SpecRegistry,
        engine: ActionEngine,
        screen: MacScreenProvider,
        input: MacInputInjector,
        failureRecorder: FailureRecorder
    ) {
        self.config = config
        self.server = server
        self.registry = registry
        self.engine = engine
        self.screen = screen
        self.input = input
        self.failureRecorder = failureRecorder
        super.init()
    }

    func startMenuBar(port: UInt16, openImmediately: Bool) {
        self.boundPort = port
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "VA"
        item.button?.toolTip = "VisualAnchor Service (127.0.0.1:\(port))"
        self.statusItem = item

        let menu = NSMenu()
        let openItem = NSMenuItem(title: "打开三图配置界面…", action: #selector(openConfigWindow), keyEquivalent: ",")
        openItem.target = self
        menu.addItem(openItem)

        menu.addItem(.separator())

        let stateItem = NSMenuItem(title: "状态: 空闲中", action: nil, keyEquivalent: "")
        stateItem.isEnabled = false
        menu.addItem(stateItem)
        self.stateMenuItem = stateItem

        let epItem = NSMenuItem(title: "地址: http://127.0.0.1:\(port)", action: #selector(copyEndpoint), keyEquivalent: "")
        epItem.target = self
        menu.addItem(epItem)
        self.endpointMenuItem = epItem

        let spItem = NSMenuItem(title: "规则: \(registry.listSpecs().count) 个已加载", action: nil, keyEquivalent: "")
        spItem.isEnabled = false
        menu.addItem(spItem)
        self.specsMenuItem = spItem

        menu.addItem(.separator())

        let scrItem = NSMenuItem(title: "屏幕录制权限: 检测中...", action: #selector(openScreenPrivacy), keyEquivalent: "")
        scrItem.target = self
        menu.addItem(scrItem)
        self.screenPermMenuItem = scrItem

        let axItem = NSMenuItem(title: "辅助功能权限: 检测中...", action: #selector(openAccessibilityPrivacy), keyEquivalent: "")
        axItem.target = self
        menu.addItem(axItem)
        self.axPermMenuItem = axItem

        let openPrivacyItem = NSMenuItem(title: "打开系统隐私与安全性设置…", action: #selector(openPrivacySettingsMenu), keyEquivalent: "")
        openPrivacyItem.target = self
        menu.addItem(openPrivacyItem)

        menu.addItem(.separator())

        let reloadItem = NSMenuItem(title: "重载规则 (Reload Specs)", action: #selector(reloadSpecs), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        let openLogsItem = NSMenuItem(title: "打开失败留档目录", action: #selector(openFailureDir), keyEquivalent: "")
        openLogsItem.target = self
        menu.addItem(openLogsItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 VisualAnchor", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        refreshPermissions()

        Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshPermissions() }
        }

        if openImmediately {
            openConfigWindow()
        }
    }

    func updateActivity(busy: Bool, detail: String?) {
        statusItem?.button?.title = busy ? "VA*" : "VA"
        stateMenuItem?.title = busy ? "状态: 执行中 (\(detail ?? ""))" : "状态: 空闲中"
    }

    private func refreshPermissions() {
        let hasScreen = screen.hasScreenCapturePermission()
        let hasAX = input.hasAccessibilityPermission()
        screenPermMenuItem?.title = hasScreen ? "屏幕录制权限: 已授权" : "屏幕录制权限: 未授权（点击去开启）"
        axPermMenuItem?.title = hasAX ? "辅助功能权限: 已授权" : "辅助功能权限: 未授权（点击去开启）"
        workbenchModel?.refreshAll()
    }

    @objc func openConfigWindow() {
        // 打开配置窗口时临时切为 regular 激活策略，确保文本输入焦点、粘贴与拖放事件正常响应
        NSApp.setActivationPolicy(.regular)

        if configWindow == nil {
            let model = ConfigWorkbenchModel(
                registry: registry,
                engine: engine,
                screen: screen,
                input: input,
                failureRecorder: failureRecorder,
                port: boundPort,
                authRequired: config.token != nil,
                onSpecsChanged: { [weak self] count in
                    self?.specsMenuItem?.title = "规则: \(count) 个已加载"
                },
                onRequestRestart: { [weak self] in
                    self?.restartSelf()
                }
            )
            self.workbenchModel = model

            let hosting = NSHostingController(rootView: ConfigWindowView(model: model))
            let win = NSWindow(contentViewController: hosting)
            win.title = "VisualAnchor · 三图可视化规则配置"
            win.styleMask = [.titled, .closable, .miniaturizable, .resizable]
            win.setContentSize(NSSize(width: 980, height: 720))
            win.isReleasedWhenClosed = false
            win.delegate = self
            win.center()
            self.configWindow = win
        } else {
            workbenchModel?.refreshAll()
        }

        configWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowWillClose(_ notification: Notification) {
        // 关闭窗口后恢复无 Dock 菜单栏常驻，服务继续后台运行
        NSApp.setActivationPolicy(.accessory)
    }

    @objc private func copyEndpoint() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("http://127.0.0.1:\(boundPort)", forType: .string)
    }

    @objc private func reloadSpecs() {
        let res = registry.reload()
        specsMenuItem?.title = "规则: \(res.loaded.count) 个已加载"
        workbenchModel?.refreshAll()
    }

    @objc private func openScreenPrivacy() {
        _ = screen.requestScreenCapturePermission()
        refreshPermissions()
    }

    @objc private func openAccessibilityPrivacy() {
        _ = input.requestAccessibilityPermission()
        refreshPermissions()
    }

    @objc private func openPrivacySettingsMenu() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    private func restartSelf() {
        server.stop()
        let bundlePath = Bundle.main.bundleURL.path
        var args = Array(CommandLine.arguments.dropFirst())
        if !args.contains("--open-ui") {
            args.append("--open-ui")
        }
        let proc = Process()
        if bundlePath.hasSuffix(".app") {
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-n", bundlePath, "--args"] + args
        } else {
            proc.executableURL = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
            proc.arguments = args
        }
        try? proc.run()
        NSApplication.shared.terminate(nil)
    }

    @objc private func openFailureDir() {
        try? FileManager.default.createDirectory(at: config.failureDir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(config.failureDir)
    }

    @objc private func quitApp() {
        server.stop()
        NSApplication.shared.terminate(nil)
    }
}

@main
struct VisualAnchorApplication {
    static func main() {
        let config = AppConfig.parse()
        AppLogger.shared.log("INFO", "VisualAnchor 启动 specsDir=\(config.specsDir.path) port=\(config.port) headless=\(config.headless) openUI=\(config.openUI)")
        let registry = SpecRegistry(specsDir: config.specsDir)
        let loadRes = registry.reload()
        AppLogger.shared.log("INFO", "规则加载完成：\(loadRes.loaded.count) 条（跳过 \(loadRes.skipped.count) 条）")
        let failureRecorder = FailureRecorder(rootDir: config.failureDir, maxEntries: 20)
        let screen = MacScreenProvider()
        let input = MacInputInjector()
        let engine = ActionEngine(screen: screen, input: input)
        AppLogger.shared.log("INFO", "初始权限：screen=\(screen.hasScreenCapturePermission()) ax=\(input.hasAccessibilityPermission())")

        final class ControllerBox: @unchecked Sendable {
            var controller: MenuBarController?
        }
        let box = ControllerBox()
        let activityCallback: (@Sendable (Bool, String?) -> Void)?
        if config.headless {
            activityCallback = nil
        } else {
            activityCallback = { busy, detail in
                DispatchQueue.main.async {
                    box.controller?.updateActivity(busy: busy, detail: detail)
                }
            }
        }
        let server = HTTPServer(
            host: "127.0.0.1",
            port: config.port,
            authToken: config.token,
            engine: engine,
            registry: registry,
            screen: screen,
            input: input,
            failureRecorder: failureRecorder,
            onActivityChange: activityCallback
        )

        final class StartResultBox: @unchecked Sendable {
            var result: Result<UInt16, Error>?
        }
        let startBox = StartResultBox()
        let sem = DispatchSemaphore(value: 0)
        Task.detached(priority: .userInitiated) {
            do {
                let port = try await server.start()
                startBox.result = .success(port)
            } catch {
                startBox.result = .failure(error)
            }
            sem.signal()
        }
        sem.wait()

        let actualPort: UInt16
        switch startBox.result {
        case .success(let port):
            actualPort = port
            AppLogger.shared.log("INFO", "HTTP 服务监听 127.0.0.1:\(actualPort)")
        case .failure(let error):
            AppLogger.shared.log("ERROR", "VisualAnchor 启动失败: \(error)")
            FileHandle.standardError.write("VisualAnchor 启动失败: \(error)\n".data(using: .utf8)!)
            exit(1)
        case nil:
            AppLogger.shared.log("ERROR", "VisualAnchor 启动失败: 未知错误")
            exit(1)
        }

        if config.headless {
            print("VisualAnchor headless listening on http://127.0.0.1:\(actualPort) (specs=\(loadRes.loaded.count), auth=\(config.token != nil))")
            fflush(stdout)
            dispatchMain()
        }

        let app: NSApplication = MainActor.assumeIsolated {
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)

            let controller = MenuBarController(
                config: config,
                server: server,
                registry: registry,
                engine: engine,
                screen: screen,
                input: input,
                failureRecorder: failureRecorder
            )
            box.controller = controller
            controller.startMenuBar(port: actualPort, openImmediately: config.openUI)
            return app
        }

        // 启动期自检：验证 app.run() 启动后 Swift @MainActor 调度畅通无死锁
        Task.detached {
            await MainActor.run {
                AppLogger.shared.log("INFO", "MainActor 调度自检通过")
            }
        }

        MainActor.assumeIsolated {
            app.run()
        }
    }
}
