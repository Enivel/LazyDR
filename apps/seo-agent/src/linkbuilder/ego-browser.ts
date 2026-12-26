import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ElementInfo, Snapshot } from "./browser.js";
import type { EgoSpaceInfo, EgoSpacesSnapshot, EgoSpacesSummary } from "./ego-window-registry.mjs";
import type { MailMessage } from "./gmail.js";
import { GoogleSignedOutError, type GoogleAuthResult } from "./google-auth.js";
import type { CapturedSubmitRequest } from "./network-capture.mjs";
import type { GoogleSessionState, SubmissionContext } from "./ego-session-guards.mjs";
import type { CheckLinkOptions, LinkCheck } from "./verify.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT_PATH = resolve(currentDir, "ego-bridge-script.mjs");

export type SessionKind = "task" | "pool" | "profile" | "verify" | "login" | "probe";

export type SessionCreateOptions = {
  kind?: SessionKind;
  label?: string;
  purpose?: string;
  /** 启用 Ego 常驻多 Tab 复用池（L2 快通道，复用热 Tab 避免每条任务开关桌面窗口） */
  pooled?: boolean;
  /** 启用 CDP 重资源拦截（默认对常规站拦截音视频/字体/广告埋点；仅已知无验证码站可额外屏蔽图片） */
  blockImages?: boolean;
  /** 是否开启 CDP 快速资源拦截（默认 true；人工/调试可关） */
  fastBlocking?: boolean;
};

export type EgoAutoCleanupStats = {
  lastRunAt: string | null;
  lastCleanedCount: number;
  totalCleanedCount: number;
  lastError: string | null;
};

export type EgoSpacesView = EgoSpacesSnapshot & {
  driver: "ego";
  autoCleanup: EgoAutoCleanupStats;
};

export type EgoSpacesCleanupResult = EgoSpacesSnapshot & {
  skipped: boolean;
  reason?: string;
  cleaned: number;
  failed: Array<{ spaceId: number; name: string; reason: string }>;
  autoCleanup: EgoAutoCleanupStats;
};

export type EgoSpaceCloseResult = EgoSpacesSnapshot & {
  closed: boolean;
  alreadyGone?: boolean;
  retried?: boolean;
  reason?: string;
  autoCleanup: EgoAutoCleanupStats;
};

export type BrowserStatus = {
  driver: "ego" | "playwright";
  launched: boolean;
  manualLogin: boolean;
  googleSession: "unknown" | "ok" | "signed_out";
  profileDir: string;
  spaces?: {
    active: number;
    waitingHuman: number;
    zombie: number;
    pinned: number;
    lastSweepAt: string | null;
    totalCleaned: number;
  };
};

/** 浏览器会话统一接口（Playwright 与 Ego Lite 双驱动共用） */
export interface IBrowserSession {
  readonly extraAllowedUrls: Set<string>;
  readonly sessionId?: string;
  readonly spaceId?: number;
  isAllowedUrl(url: string): boolean;
  goto(url: string): Promise<void>;
  settle(ms?: number): Promise<void>;
  snapshot(): Promise<Snapshot>;
  click(ref: string): Promise<void>;
  /** 原始输入转发（实时画面接管用） */
  input?(events: unknown[]): Promise<{ sent: number }>;
  /** 当前页 JPEG 帧 */
  frameJpeg?(quality?: number): Promise<Buffer>;
  /** 按坐标派发一次点击（路径规划 + 内核派发）；驱动不支持时缺省 */
  pointerClick?(x: number, y: number, options?: { button?: "left" | "right" | "middle"; wander?: boolean }): Promise<{ landedAt: { x: number; y: number }; points: number; hz: number; elapsedMs?: number; wander?: { legs: number; points: number; elapsedMs: number } | null }>;
  type(ref: string, text: string): Promise<void>;
  fillPassword(ref: string, password: string): Promise<void>;
  insertLinkedHtml(ref: string, html: string, plain: string, landingUrl: string): Promise<string>;
  select(ref: string, value: string): Promise<void>;
  check(ref: string, checked: boolean): Promise<void>;
  press(key: string): Promise<void>;
  upload(ref: string, filePath: string): Promise<void>;
  scroll(direction: "top" | "down" | "up" | "bottom"): Promise<string | void>;
  switchTo(pageId: number): Promise<void>;
  findLink(url: string): Promise<{ href: string; rel: string } | null>;
  countTexts(snippets: string[]): Promise<number[]>;
  pageText(): Promise<string>;
  currentUrl(): Promise<string>;
  wait(ms: number): Promise<void>;
  bringToFront(): Promise<void>;
  evalString<T = unknown>(expr: string): Promise<T>;
  submissionContext?(action?: { ref?: string; key?: string }): Promise<SubmissionContext>;
  screenshot(path: string): Promise<void>;
  captureLinkScreenshot(landingHost: string, outputPath: string): Promise<boolean>;
  /** 点击提交前开启网络抓包监听（忽略历史缓存事件） */
  beginNetworkCapture?(): Promise<void>;
  /** 收集提交点击期间捕获到的非噪声 POST/AJAX 请求与响应摘要 */
  collectSubmitNetwork?(): Promise<CapturedSubmitRequest[]>;
  googleSignIn(email: string, clickRef?: string): Promise<GoogleAuthResult>;
  searchGmail(query: string): Promise<MailMessage[]>;
  /** 将当前任务空间交由用户在 Ego Lite 界面中人工操作（仅 Ego 驱动生效） */
  handOff?(): Promise<void>;
  /** 用户操作完成后重新接管任务空间（仅 Ego 驱动生效） */
  takeOver?(): Promise<void>;
  /** 当前桥接进程是否已处于连接状态（避免僵尸巡检在 Ego 未启动时强行冷拉起 Ego Lite） */
  isBridgeRunning?(): boolean;
  close(): Promise<void>;
}

/** 浏览器管理器统一接口 */
export interface IBrowserManager {
  newSession(allowedDomains: string[], options?: SessionCreateOptions): Promise<IBrowserSession>;
  openManualLogin(url?: string): Promise<void>;
  finishManualLogin(): Promise<BrowserStatus & { loggedIn: boolean }>;
  setGoogleSession(state: "ok" | "signed_out" | "unknown"): void;
  checkGoogleSession(context?: unknown): Promise<GoogleSessionState>;
  status(): BrowserStatus;
  /** 用浏览器验证页面是否包含指向 landingUrl 的超链接并可顺手截取高亮成果图 */
  verifyUrl?(pageUrl: string, landingUrl: string, snippets: string[], options?: CheckLinkOptions & { captureOnly?: boolean }): Promise<LinkCheck>;
  /** 列出当前受管与外部 Ego 窗口状态（仅 Ego 驱动实现） */
  listSpaces?(): Promise<EgoSpacesView>;
  /** 自动/手动清理当前无活跃托管的僵尸窗口（仅 Ego 驱动实现） */
  cleanupZombieSpaces?(options?: { includePinned?: boolean; waitForCreating?: boolean }): Promise<EgoSpacesCleanupResult>;
  /** 按 spaceId 手动关闭某个工作台创建的窗口（仅 Ego 驱动实现） */
  closeSpace?(spaceId: number, options?: { force?: boolean }): Promise<EgoSpaceCloseResult>;
  /** 轻量健康探测：仅探测已在运行的 Ego 桥接，绝不冷拉起已退出的 Ego */
  probeHealth?(): Promise<{ ok: boolean; bridgeRunning: boolean; reason?: string }>;
  /** 当前桥接进程是否已处于连接状态（避免僵尸巡检在 Ego 未启动时强行冷拉起 Ego Lite） */
  isBridgeRunning?(): boolean;
  close(): Promise<void>;
}

/**
 * 管理常驻 `ego-browser nodejs` 桥接子进程，通过本地 127.0.0.1 JSON-RPC 通信。
 * 这样无需为每个动作冷启动子进程，同时保留完整的 TaskSpace / Page 句柄与并发能力。
 */
class EgoBridgeClient {
  private child: ChildProcess | null = null;
  private port: number | null = null;
  private token = "";
  private starting: Promise<void> | null = null;
  private exitHookRegistered = false;

  get running() {
    return Boolean(this.child && this.port != null);
  }

  private egoBin() {
    return process.env.EGO_BROWSER_BIN || "ego-browser";
  }

  private async ensureStarted(): Promise<void> {
    if (this.running) return;
    this.starting ??= this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private start(): Promise<void> {
    return new Promise((resolveReady, rejectReady) => {
      const token = randomBytes(24).toString("hex");
      const profileId = (process.env.PUBLISH_EGO_PROFILE_ID ?? "").trim();
      const readyFile = resolve(tmpdir(), `ego-seo-bridge-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.json`);
      const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const rawScript = readFileSync(BRIDGE_SCRIPT_PATH, "utf8");
      const script = rawScript
        .replaceAll("__BRIDGE_TOKEN__", token)
        .replaceAll("__PROFILE_ID__", esc(profileId))
        .replaceAll("__READY_FILE__", esc(readyFile))
        .replaceAll("__POINTER_DIR_URL__", pathToFileURL(resolve(process.env.UI_POINTER_DIR || resolve(currentDir, "../../../../services/ui-pointer"))).href)
        .replaceAll("__IFRAME_PARSER_URL__", esc(pathToFileURL(resolve(currentDir, "ego-iframe-parser.mjs")).href))
        .replaceAll("__NETWORK_CAPTURE_URL__", esc(pathToFileURL(resolve(currentDir, "network-capture.mjs")).href))
        .replaceAll("__EGO_GUARDS_URL__", esc(pathToFileURL(resolve(currentDir, "ego-session-guards.mjs")).href))
        .replaceAll("__WINDOW_REGISTRY_URL__", esc(pathToFileURL(resolve(currentDir, "ego-window-registry.mjs")).href));

      const args = ["nodejs"];
      if (process.env.EGO_SERVER_NAME) args.unshift(`--ego-server-name=${process.env.EGO_SERVER_NAME}`);
      const child = spawn(this.egoBin(), args, { stdio: ["pipe", "pipe", "pipe"] });

      let settled = false;
      let stderrBuf = "";
      const cleanupReady = () => {
        try { if (existsSync(readyFile)) rmSync(readyFile, { force: true }); } catch { /* ignore */ }
      };
      const poll = setInterval(() => {
        if (settled || !existsSync(readyFile)) return;
        try {
          const info = JSON.parse(readFileSync(readyFile, "utf8")) as { port: number };
          if (info?.port) {
            this.child = child;
            this.port = info.port;
            this.token = token;
            settled = true;
            clearInterval(poll);
            clearTimeout(timer);
            cleanupReady();
            resolveReady();
          }
        } catch { /* wait next tick */ }
      }, 60);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        cleanupReady();
        child.kill("SIGTERM");
        rejectReady(new Error(`启动 Ego Lite 桥接超时（20s）。请确认 Ego Lite 已安装且正在运行。${stderrBuf.slice(0, 240)}`));
      }, 20_000);

      child.stdin.on("error", () => { /* ignore EPIPE if child exits early */ });
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stdout.on("data", () => { /* drain stdout so pipe never blocks */ });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-2000);
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearInterval(poll);
          clearTimeout(timer);
          cleanupReady();
          rejectReady(new Error(`无法启动 ${this.egoBin()}：${err.message}`));
        }
      });

      child.on("exit", (code) => {
        if (this.child === child) {
          this.child = null;
          this.port = null;
        }
        if (!settled) {
          settled = true;
          clearInterval(poll);
          clearTimeout(timer);
          cleanupReady();
          rejectReady(new Error(`Ego Lite 桥接进程意外退出（code=${code}）：${stderrBuf.slice(0, 300)}`));
        }
      });

      if (!this.exitHookRegistered) {
        this.exitHookRegistered = true;
        process.on("exit", () => {
          this.child?.kill("SIGTERM");
        });
      }

      // 将桥接脚本通过 stdin 灌入 ego-browser nodejs 并关闭 stdin 以触发执行
      child.stdin.end(script, "utf8");
    });
  }

  private lastStallReport = 0;
  private consecutiveTimeouts = 0;
  private protectedSessions = 0;
  private static seq = 0;
  readonly name = `控制进程#${EgoBridgeClient.seq++}`;

  constructor(private readonly canAutoRecycle: () => boolean = () => true) {}

  markProtected(delta: 1 | -1) {
    this.protectedSessions = Math.max(0, this.protectedSessions + delta);
  }

  /** 连续多次超时卡死时回收并重建本控制进程（不波及其他进程，也不打断人工接管/登录窗口） */
  private recycleStuck(method: string): boolean {
    const child = this.child;
    if (!child || this.protectedSessions > 0 || !this.canAutoRecycle()) return false;
    this.child = null;
    this.port = null;
    this.consecutiveTimeouts = 0;
    console.warn(`[linkbuilder] Ego ${this.name} 连续超时卡死（最后调用 ${method}），自动回收该控制进程以便下次重建`);
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    child.unref();
    return true;
  }

  /** 调用超时时读出该进程当时正在执行的调用和卡顿记录写入日志，用来定位是哪个操作把通道堵住了（只记录，不改变任何行为） */
  private reportStall(method: string, timeoutMs: number) {
    if (Date.now() - this.lastStallReport < 20_000 || !this.port) return;
    this.lastStallReport = Date.now();
    const port = this.port;
    void fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ method: "debug.state", params: {} }),
    })
      .then((r) => r.json())
      .then((payload: { result?: unknown }) => {
        console.warn(`[linkbuilder] Ego ${this.name} 调用 ${method} 超时（${Math.round(timeoutMs / 1000)}s），当时状态：${JSON.stringify(payload?.result ?? payload).slice(0, 1500)}`);
      })
      .catch((e) => {
        console.warn(`[linkbuilder] Ego ${this.name} 调用 ${method} 超时，且诊断接口 8 秒内无响应（进程本身卡死）：${e instanceof Error ? e.message : String(e)}`);
      });
  }

  /** 仅对已在运行的桥接做轻量 RPC 探活，绝不冷拉起新进程 */
  async probe(timeoutMs = 8_000): Promise<{ ok: boolean; reason?: string }> {
    if (!this.running || !this.port) return { ok: false, reason: "bridge_stopped" };
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/rpc`, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ method: "debug.state", params: {} }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !payload?.ok) {
        return { ok: false, reason: payload?.error ?? `HTTP ${response.status}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<T> {
    const readOnlyRetryable =
      method === "session.snapshot" ||
      method === "session.currentUrl" ||
      method === "session.pageText" ||
      method === "session.frameJpeg" ||
      method === "session.wait";
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureStarted();
      const port = this.port;
      if (!port) throw new Error("Ego Lite 桥接未就绪");
      try {
        const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
          method: "POST",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({ method, params }),
        });
        const payload = await response.json().catch(() => null) as { ok?: boolean; result?: T; error?: string } | null;
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error ?? `Ego 桥接调用 ${method} 失败（HTTP ${response.status}）`);
        }
        this.consecutiveTimeouts = 0;
        return payload.result as T;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const transient = /fetch failed|ECONNRESET|EPIPE|socket hang up|aborted due to timeout/i.test(msg);
        let recycled = false;
        if (/aborted due to timeout/i.test(msg)) {
          this.reportStall(method, timeoutMs);
          this.consecutiveTimeouts += 1;
          if (this.consecutiveTimeouts >= 3) {
            recycled = this.recycleStuck(method);
          }
        }
        if (!recycled && attempt === 0 && readOnlyRetryable && transient) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        if (/aborted due to timeout/i.test(msg)) {
          throw new Error(`EGO_RPC_TIMEOUT(${method}): ${msg}`);
        }
        throw err;
      }
    }
    throw new Error(`Ego 桥接调用 ${method} 失败`);
  }

  async close() {
    const child = this.child;
    if (!child) return;
    try {
      await this.call("shutdown", {}, 8000);
    } catch { /* ignore */ }
    child.kill("SIGTERM");
    child.unref();
    this.child = null;
    this.port = null;
  }
}

/** Cloudflare 全屏验证页的标题（各语言） */
const CF_INTERSTITIAL_TITLE = /^(just a moment|attention required|请稍候|請稍候|security check|one moment|un instant|einen moment|un momento|um momento)/i;

export class EgoBrowserSession implements IBrowserSession {
  readonly extraAllowedUrls = new Set<string>();
  private closed = false;
  private handedOff = false;

  constructor(
    private readonly bridge: EgoBridgeClient,
    readonly sessionId: string,
    private readonly allowedDomains: string[],
    readonly spaceId?: number,
    private readonly onClosed?: () => void,
  ) {}

  isAllowedUrl(url: string) {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return false;
      if (this.extraAllowedUrls.has(parsed.href)) return true;
      return this.allowedDomains.some((domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`));
    } catch {
      return false;
    }
  }

  async goto(url: string) {
    await this.bridge.call("session.goto", { sessionId: this.sessionId, url }, 60_000);
  }

  async settle(ms = 1200) {
    await this.bridge.call("session.wait", { sessionId: this.sessionId, ms }, ms + 15_000);
  }

  async snapshot(): Promise<Snapshot> {
    // Cloudflare 全屏验证页：只读标题/地址返回精简快照，不跑完整的页面采集。
    // Ego 实测：在验证页上跑一次完整采集（点击前或点击后都算），之后再怎么点验证框都会被判失败；
    // 不跑完整采集、点完安静等待则能通过（neogaf / antionline / bookclubforum / bookmarkspring 等）。
    const light = await this.bridge
      .call<{ value: { href: string; title: string; cf: boolean } }>(
        "session.evalString",
        {
          sessionId: this.sessionId,
          expr: `({ href: location.href, title: document.title, cf: Boolean(document.querySelector("script[src*='/cdn-cgi/challenge-platform/']")) })`,
        },
        15_000,
      )
      .then((res) => res?.value)
      .catch(() => null);
    if (light && light.cf && CF_INTERSTITIAL_TITLE.test((light.title || "").trim())) {
      return {
        pageId: 1,
        url: light.href,
        title: light.title,
        pages: [{ id: 1, url: light.href, title: light.title }],
        text: "Cloudflare 安全验证页：正在执行安全验证（請稍候 / Just a moment）。页面中央有「请验证您是真人 / 驗證您是人類」复选框。为避免干扰验证，本页快照已精简，不含元素编号；需要点验证框时用 vision_click。",
        elements: [],
        dialogs: [],
        captchas: ["Cloudflare Turnstile"],
      };
    }
    return this.bridge.call<Snapshot>("session.snapshot", { sessionId: this.sessionId }, 30_000);
  }

  async click(ref: string) {
    await this.bridge.call("session.click", { sessionId: this.sessionId, ref }, 45_000);
  }

  async input(events: unknown[]) {
    return this.bridge.call<{ sent: number }>("session.input", { sessionId: this.sessionId, events }, 30_000);
  }

  /** 调试：只执行快照里的某一步（仅本机调试接口使用） */
  async debugSnapshotPart(part: string) {
    return this.bridge.call<unknown>("session.debugSnapshotPart", { sessionId: this.sessionId, part }, 30_000);
  }

  /** 调试：执行一条原始 CDP 命令（仅本机调试接口使用） */
  async debugCdp(method: string, params: Record<string, unknown> = {}) {
    return this.bridge.call<unknown>("session.debugCdp", { sessionId: this.sessionId, method, params }, 20_000);
  }

  async frameJpeg(quality = 62) {
    const res = await this.bridge.call<{ data: string }>("session.frameJpeg", { sessionId: this.sessionId, quality }, 20_000);
    return Buffer.from(res?.data ?? "", "base64");
  }

  async pointerClick(x: number, y: number, options: { button?: "left" | "right" | "middle"; wander?: boolean } = {}) {
    return this.bridge.call<{ landedAt: { x: number; y: number }; points: number; hz: number; elapsedMs?: number; wander?: { legs: number; points: number; elapsedMs: number } | null }>(
      "session.pointerClick",
      { sessionId: this.sessionId, x, y, button: options.button ?? "left", wander: Boolean(options.wander) },
      45_000,
    );
  }

  async type(ref: string, text: string) {
    await this.bridge.call("session.type", { sessionId: this.sessionId, ref, text }, 30_000);
  }

  async fillPassword(ref: string, password: string) {
    await this.bridge.call("session.type", { sessionId: this.sessionId, ref, text: password }, 30_000);
  }

  async insertLinkedHtml(ref: string, html: string, plain: string, landingUrl: string): Promise<string> {
    const res = await this.bridge.call<{ method: string }>("session.insertLinkedHtml", {
      sessionId: this.sessionId, ref, html, plain, landingUrl,
    }, 30_000);
    return res.method;
  }

  async select(ref: string, value: string) {
    await this.bridge.call("session.select", { sessionId: this.sessionId, ref, value }, 25_000);
  }

  async check(ref: string, checked: boolean) {
    await this.bridge.call("session.check", { sessionId: this.sessionId, ref, checked }, 20_000);
  }

  async press(key: string) {
    await this.bridge.call("session.press", { sessionId: this.sessionId, key }, 20_000);
  }

  async upload(ref: string, filePath: string) {
    await this.bridge.call("session.upload", { sessionId: this.sessionId, ref, filePath }, 30_000);
  }

  async scroll(direction: "top" | "down" | "up" | "bottom"): Promise<string | void> {
    const res = await this.bridge.call<{ ok?: boolean; summary?: string }>("session.scroll", { sessionId: this.sessionId, direction }, 30_000);
    return res?.summary;
  }

  async switchTo(pageId: number) {
    await this.bridge.call("session.switchTo", { sessionId: this.sessionId, pageId }, 15_000);
  }

  async findLink(url: string): Promise<{ href: string; rel: string } | null> {
    const res = await this.bridge.call<{ href: string; rel: string } | null>("session.findLink", { sessionId: this.sessionId, url }, 20_000);
    return res ?? null;
  }

  async countTexts(snippets: string[]): Promise<number[]> {
    return this.bridge.call<number[]>("session.countTexts", { sessionId: this.sessionId, snippets }, 20_000);
  }

  async pageText(): Promise<string> {
    const res = await this.bridge.call<{ text: string }>("session.pageText", { sessionId: this.sessionId }, 20_000);
    return res.text ?? "";
  }

  async currentUrl(): Promise<string> {
    const res = await this.bridge.call<{ url: string }>("session.currentUrl", { sessionId: this.sessionId }, 15_000);
    return res.url ?? "";
  }

  async wait(ms: number) {
    await this.bridge.call("session.wait", { sessionId: this.sessionId, ms }, ms + 15_000);
  }

  async bringToFront() {
    await this.bridge.call("session.bringToFront", { sessionId: this.sessionId }, 15_000);
  }

  async evalString<T = unknown>(expr: string): Promise<T> {
    const res = await this.bridge.call<{ value: T }>("session.evalString", { sessionId: this.sessionId, expr }, 25_000);
    return res.value;
  }

  async screenshot(outputPath: string) {
    await this.bridge.call("session.screenshot", { sessionId: this.sessionId, outputPath }, 25_000).catch(() => undefined);
  }

  async captureLinkScreenshot(landingHost: string, outputPath: string): Promise<boolean> {
    const res = await this.bridge.call<{ saved: boolean }>("session.captureLinkScreenshot", {
      sessionId: this.sessionId, landingHost, outputPath,
    }, 25_000).catch(() => ({ saved: false }));
    return Boolean(res.saved);
  }

  async beginNetworkCapture(): Promise<void> {
    const res = await this.bridge.call<{ ok: boolean }>("session.beginNetworkCapture", { sessionId: this.sessionId }, 15_000);
    if (!res.ok) throw new Error("未能开启提交抓包");
  }

  async submissionContext(action: { ref?: string; key?: string } = {}): Promise<SubmissionContext> {
    return this.bridge.call<SubmissionContext>("session.submissionContext", { sessionId: this.sessionId, ...action }, 15_000);
  }

  async collectSubmitNetwork(): Promise<CapturedSubmitRequest[]> {
    const res = await this.bridge.call<{ requests: CapturedSubmitRequest[] }>(
      "session.collectSubmitNetwork",
      { sessionId: this.sessionId },
      20_000,
    );
    if (!Array.isArray(res.requests)) throw new Error("提交抓包结果不可用");
    return res.requests;
  }

  async googleSignIn(email: string, clickRef?: string): Promise<GoogleAuthResult> {
    return this.bridge.call<GoogleAuthResult>("session.googleSignIn", {
      sessionId: this.sessionId, email, clickRef,
    }, 90_000);
  }

  async searchGmail(query: string): Promise<MailMessage[]> {
    const res = await this.bridge.call<{ signedOut: boolean; messages: MailMessage[] }>("session.searchGmail", {
      sessionId: this.sessionId, query,
    }, 180_000);
    if (res.signedOut) {
      throw new GoogleSignedOutError("Ego Lite 的 Gmail 未登录，请先点击“登录 Google”");
    }
    return res.messages ?? [];
  }

  async handOff() {
    await this.bridge.call("session.handOff", { sessionId: this.sessionId }, 15_000);
    if (!this.handedOff) {
      this.handedOff = true;
      this.bridge.markProtected(1);
    }
  }

  async takeOver() {
    await this.bridge.call("session.takeOver", { sessionId: this.sessionId }, 20_000);
    if (this.handedOff) {
      this.handedOff = false;
      this.bridge.markProtected(-1);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.handedOff) {
      this.handedOff = false;
      this.bridge.markProtected(-1);
    }
    this.onClosed?.();
    await this.bridge.call("session.close", { sessionId: this.sessionId }, 15_000).catch(() => undefined);
  }
}

/**
 * 控制进程数量（默认 1 = 原有单进程行为）。压测表明一个 ego-browser nodejs 进程同一时间只能处理一条指令，
 * 把发布任务分散到多个进程后吞吐可提高数倍；登录、核验、窗口清理等全局操作始终走主进程。
 */
function egoBridgeCount() {
  const n = Number(process.env.PUBLISH_EGO_BRIDGES ?? 1);
  return Number.isFinite(n) ? Math.max(1, Math.min(6, Math.floor(n))) : 1;
}

type ActiveRecord = { spaceId: number } & Record<string, unknown>;

/** 基于 Ego Lite 协议的浏览器管理器：不自行启动 Chrome，全部复用本地 Ego Lite */
export class EgoBrowserManager implements IBrowserManager {
  private readonly bridge = new EgoBridgeClient(() => !this.manualLogin);
  /** 多控制进程模式下的额外进程（只承接发布/探索任务的会话） */
  private readonly workers: EgoBridgeClient[] = [];
  private readonly bridgeLoad = new Map<EgoBridgeClient, number>();
  private manualLogin = false;
  private googleSession: GoogleSessionState = "unknown";
  private googleRevision = 0;
  private googleProbe: Promise<GoogleSessionState> | null = null;
  private lastSpacesSummary: EgoSpacesSummary | null = null;
  private cleanupStats: EgoAutoCleanupStats = {
    lastRunAt: null,
    lastCleanedCount: 0,
    totalCleanedCount: 0,
    lastError: null,
  };
  private cleaningPromise: Promise<EgoSpacesCleanupResult> | null = null;

  private recordSummary(summary?: EgoSpacesSummary | null) {
    if (summary) this.lastSpacesSummary = summary;
  }

  isBridgeRunning(): boolean {
    return this.bridge.running || this.workers.some((w) => w.running);
  }

  /** 轻量探测当前运行中的 Ego 桥接健康度，绝不拉起已退出的 Ego 进程 */
  async probeHealth(): Promise<{ ok: boolean; bridgeRunning: boolean; reason?: string }> {
    const activeBridges = [this.bridge, ...this.workers].filter((b) => b.running);
    if (!activeBridges.length) {
      return { ok: false, bridgeRunning: false, reason: "Ego Lite 桥接进程未运行" };
    }
    const results = await Promise.all(activeBridges.map(async (b) => ({ name: b.name, ...(await b.probe(8_000)) })));
    const failed = results.find((r) => !r.ok);
    if (failed) {
      return { ok: false, bridgeRunning: this.isBridgeRunning(), reason: `${failed.name} 无响应：${failed.reason ?? "unknown"}` };
    }
    return { ok: true, bridgeRunning: true };
  }

  private taskBridges(): EgoBridgeClient[] {
    const n = egoBridgeCount();
    while (this.workers.length < n - 1) this.workers.push(new EgoBridgeClient());
    return [this.bridge, ...this.workers.slice(0, n - 1)];
  }

  /** 发布/探索任务分到当前会话最少的控制进程；其他会话类型一律留在主进程 */
  private pickBridge(kind: SessionKind): EgoBridgeClient {
    if (kind !== "task") return this.bridge;
    const list = this.taskBridges();
    if (list.length === 1) return this.bridge;
    return list.reduce((best, b) => ((this.bridgeLoad.get(b) ?? 0) < (this.bridgeLoad.get(best) ?? 0) ? b : best));
  }

  /**
   * 收集其他控制进程正在使用的窗口。任一在运行的进程没能上报时返回 complete=false，
   * 清理方据此跳过本轮，绝不在信息不全时关窗口。
   */
  private async workerActive(exclude?: EgoBridgeClient) {
    const records: ActiveRecord[] = [];
    const owners = new Map<number, EgoBridgeClient>();
    let complete = true;
    let creating = false;
    for (const w of this.workers) {
      if (w === exclude || !w.running) continue;
      const res = await w.call<{ records: ActiveRecord[]; creating?: boolean }>("spaces.active", {}, 10_000).catch(() => null);
      if (!Array.isArray(res?.records) || res.records.some((rec) => !Number.isFinite(rec?.spaceId))) {
        complete = false;
        continue;
      }
      if (res.creating) creating = true;
      for (const rec of res.records) {
        records.push(rec);
        owners.set(Number(rec.spaceId), w);
      }
    }
    return { records, owners, complete, creating };
  }

  async newSession(allowedDomains: string[], options?: SessionCreateOptions): Promise<IBrowserSession> {
    if (this.manualLogin) throw new Error("Ego Lite 的 Google 登录空间还开着，请点「我已登录，继续执行」后继续");
    const label = options?.label || allowedDomains[0] || "site";
    const kind = options?.kind ?? "task";
    const bridge = this.pickBridge(kind);
    const multi = egoBridgeCount() > 1;
    // 先占位再创建：否则同时发起的多个任务会看到同样的负载，全部挤到同一个进程
    this.bridgeLoad.set(bridge, (this.bridgeLoad.get(bridge) ?? 0) + 1);
    const release = () => this.bridgeLoad.set(bridge, Math.max(0, (this.bridgeLoad.get(bridge) ?? 1) - 1));
    let created: { sessionId: string; spaceId?: number };
    try {
      created = await bridge.call<{ sessionId: string; spaceId?: number }>(
      "session.create",
      {
        label,
        kind,
        purpose: options?.purpose ?? null,
        // 多控制进程模式不用池化：各进程各自建池会成倍增加窗口，压测中池化在并发 5 时吞吐只有独立窗口的一半
        pooled: multi ? false : Boolean(options?.pooled),
        blockImages: Boolean(options?.blockImages),
        fastBlocking: options?.fastBlocking !== false,
        // 测试开关：PUBLISH_PAGE_GUARDS=false 时不往页面注入「屏蔽权限弹窗」脚本（默认照常注入）
        pageGuards: process.env.PUBLISH_PAGE_GUARDS !== "false",
      },
      45_000,
    );
    } catch (err) {
      release();
      throw err;
    }
    return new EgoBrowserSession(bridge, created.sessionId, allowedDomains, created.spaceId, release);
  }

  async openManualLogin(url = "https://accounts.google.com/") {
    if (this.manualLogin) return;
    this.setGoogleSession("unknown");
    this.manualLogin = true;
    try {
      await this.bridge.call("openManualLogin", { url }, 35_000);
    } catch (err) {
      this.manualLogin = false;
      throw err;
    }
  }

  async finishManualLogin() {
    this.setGoogleSession("unknown");
    const state = await this.readGoogleSession("finishManualLogin");
    this.manualLogin = false;
    return { ...this.status(), googleSession: state, loggedIn: state === "ok" };
  }

  setGoogleSession(state: GoogleSessionState) {
    this.googleRevision++;
    this.googleProbe = null;
    this.googleSession = state;
  }

  private async readGoogleSession(method: "checkGoogleSession" | "finishManualLogin"): Promise<GoogleSessionState> {
    const revision = this.googleRevision;
    const result = await this.bridge.call<{ state: GoogleSessionState }>(method, {}, 45_000).catch(() => null);
    if (revision !== this.googleRevision) return "unknown";
    this.googleSession = result?.state === "ok" || result?.state === "signed_out" ? result.state : "unknown";
    return this.googleSession;
  }

  async checkGoogleSession(): Promise<GoogleSessionState> {
    if (this.manualLogin) return "unknown";
    if (!this.googleProbe) {
      const probe = this.readGoogleSession("checkGoogleSession").finally(() => {
        if (this.googleProbe === probe) this.googleProbe = null;
      });
      this.googleProbe = probe;
    }
    return this.googleProbe;
  }

  async verifyUrl(
    pageUrl: string,
    landingUrl: string,
    snippets: string[] = [],
    options: CheckLinkOptions & { captureOnly?: boolean } = {},
  ): Promise<LinkCheck> {
    return this.bridge.call<LinkCheck>("verifyUrl", {
      pageUrl,
      landingUrl,
      snippets,
      screenshotPath: options.screenshotPath,
      captureOnly: Boolean(options.captureOnly),
    }, 120_000);
  }

  async listSpaces(): Promise<EgoSpacesView> {
    const { records, complete } = await this.workerActive();
    if (!complete) throw new Error("有控制进程未上报正在使用的窗口，请稍后刷新");
    const res = await this.bridge.call<EgoSpacesSnapshot>("spaces.list", { extraActive: records }, 25_000);
    this.recordSummary(res.summary);
    return {
      ...res,
      driver: "ego",
      autoCleanup: { ...this.cleanupStats },
    };
  }

  async cleanupZombieSpaces(options: { includePinned?: boolean; waitForCreating?: boolean } = {}): Promise<EgoSpacesCleanupResult> {
    if (this.cleaningPromise) return this.cleaningPromise;
    const run = (async (): Promise<EgoSpacesCleanupResult> => {
      try {
        // 先限定候选范围，再取各进程的活跃记录，防止把上报后才新建的窗口当作残留。
        let candidateIds: number[] | undefined;
        if (this.workers.length || egoBridgeCount() > 1) {
          const snapshot = await this.bridge.call<EgoSpacesSnapshot>("spaces.list", {}, 25_000);
          candidateIds = snapshot.spaces
            .filter((s) => s.canAutoClean || (options.includePinned && s.status === "pinned"))
            .map((s) => s.spaceId);
        }
        const others = await this.workerActive();
        if (!others.complete) {
          // 有控制进程没响应，判断不了哪些窗口在用：这一轮不清理
          throw new Error("有控制进程未上报正在使用的窗口，本轮跳过清理");
        }
        if (others.creating) throw new Error("其他控制进程正在创建窗口，本轮跳过清理");
        const res = await this.bridge.call<Omit<EgoSpacesCleanupResult, "autoCleanup">>(
          "spaces.cleanup",
          {
            includePinned: Boolean(options.includePinned),
            waitForCreating: Boolean(options.waitForCreating),
            extraActive: others.records,
            candidateIds,
          },
          90_000,
        );
        this.recordSummary(res.summary);
        this.cleanupStats.lastRunAt = new Date().toISOString();
        this.cleanupStats.lastCleanedCount = res.cleaned ?? 0;
        this.cleanupStats.totalCleanedCount += res.cleaned ?? 0;
        this.cleanupStats.lastError =
          res.failed?.length && res.summary.zombie > 0
            ? `${res.failed.length} 个窗口未能关闭（${res.failed[0].reason}）`
            : null;
        return { ...res, autoCleanup: { ...this.cleanupStats } };
      } catch (err) {
        this.cleanupStats.lastRunAt = new Date().toISOString();
        this.cleanupStats.lastCleanedCount = 0;
        this.cleanupStats.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    })();
    this.cleaningPromise = run;
    try {
      return await run;
    } finally {
      if (this.cleaningPromise === run) this.cleaningPromise = null;
    }
  }

  async closeSpace(spaceId: number, options: { force?: boolean } = {}): Promise<EgoSpaceCloseResult> {
    // 窗口属于哪个控制进程就交给哪个进程关，这样它会同时清掉自己的会话记录
    const all = await this.workerActive();
    if (!all.complete) throw new Error("有控制进程未上报正在使用的窗口，请稍后重试");
    const owner = all.owners.get(Number(spaceId)) ?? this.bridge;
    const extraActive = owner === this.bridge ? all.records : (await this.workerActive(owner)).records;
    const res = await owner.call<Omit<EgoSpaceCloseResult, "autoCleanup">>(
      "spaces.close",
      { spaceId, force: Boolean(options.force), extraActive },
      40_000,
    );
    this.recordSummary(res.summary);
    if (res.closed && !res.alreadyGone) {
      this.cleanupStats.totalCleanedCount += 1;
    }
    return { ...res, autoCleanup: { ...this.cleanupStats } };
  }

  status(): BrowserStatus {
    return {
      driver: "ego",
      launched: this.isBridgeRunning(),
      manualLogin: this.manualLogin,
      googleSession: this.googleSession,
      profileDir: `ego-lite:${process.env.PUBLISH_EGO_PROFILE_ID || "Default"}`,
      spaces: {
        active: this.lastSpacesSummary?.active ?? 0,
        waitingHuman: this.lastSpacesSummary?.waitingHuman ?? 0,
        zombie: this.lastSpacesSummary?.zombie ?? 0,
        pinned: this.lastSpacesSummary?.pinned ?? 0,
        lastSweepAt: this.cleanupStats.lastRunAt,
        totalCleaned: this.cleanupStats.totalCleanedCount,
      },
    };
  }

  async close() {
    this.manualLogin = false;
    await Promise.all([this.bridge.close(), ...this.workers.map((w) => w.close())]);
  }
}

/** 将鼠标/键盘事件按时间戳节奏转发到会话（供实时画面接管复用） */
export async function dispatchSessionInput(session: IBrowserSession, events: unknown[], pace = false, check?: () => void): Promise<{ sent: number }> {
  if (!session.input) throw new Error("当前驱动不支持输入转发");
  if (pace && Array.isArray(events) && events.length > 1) {
    const base = typeof (events[0] as { at?: number })?.at === "number" ? (events[0] as { at: number }).at : 0;
    const start = Date.now();
    for (const ev of events as Array<{ at?: number }>) {
      const at = typeof ev.at === "number" ? ev.at - base : 0;
      const wait = start + at - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      check?.();
      await session.input([ev]);
    }
    return { sent: events.length };
  }
  check?.();
  return session.input(events);
}

export type { ElementInfo, Snapshot, EgoSpaceInfo, EgoSpacesSnapshot, EgoSpacesSummary };
