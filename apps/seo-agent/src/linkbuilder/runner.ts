import { execFile } from "node:child_process";
import type { GoogleSessionState } from "./ego-session-guards.mjs";
import { getSeoDatabase } from "../db/seo-database.js";
import { EVIDENCE_DIR, drainBoostJudgments, resumePublicPageAudits, runJob, verifyJob, type HumanDecision, type HumanWaitWindow } from "./agent.js";
import { pruneEvidenceDirectory } from "./failure-bundle.js";
import { browserManager } from "./browser.js";
import { cloudSync } from "./cloud-sync.js";
import { resumeSiteIntake } from "./site-intake.js";
import { contentPrefetcher } from "./content-prefetch.js";
import { dispatchSessionInput, type IBrowserSession } from "./ego-browser.js";
import { formatManagedSpaceName, type EgoSpaceInfo } from "./ego-window-registry.mjs";
import { GoogleSignedOutError } from "./google-auth.js";
import { runHttpDirectJob } from "./http-submitter.js";
import { appendHumanTextEvent, type HumanFocusMeta, type HumanTraceEvent } from "./human-trace.js";
import { ModelServiceError, ModelUnavailableError } from "./model.js";
import { maxJobAttempts, type LinkStore } from "./store.js";
import type { DispatchChannel, RunnerChannelConfig } from "./types.js";

function probeElementScript(x: number, y: number): string {
  const px = Math.round(x);
  const py = Math.round(y);
  return `(() => {
    const raw = document.elementFromPoint(${px}, ${py});
    if (!raw) return null;
    const el = raw.closest("a,button,input,textarea,select,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],label") || raw;
    const tag = (el.tagName || "").toLowerCase();
    const type = (el.getAttribute && el.getAttribute("type") || "").toLowerCase();
    const role = (el.getAttribute && el.getAttribute("role") || "").toLowerCase();
    const id = el.getAttribute && el.getAttribute("id");
    const lbl = id ? document.querySelector('label[for="' + id.replace(/"/g, '\\\\"') + '"]') : null;
    const wrap = el.closest && el.closest("label");
    const rawName = (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title")))
      || (lbl && lbl.innerText)
      || (wrap && wrap.innerText)
      || (el.innerText || el.textContent || "");
    const name = String(rawName || "").replace(/\\s+/g, " ").trim().slice(0, 60);
    const checked = type === "checkbox" || type === "radio" ? Boolean(el.checked)
      : (el.getAttribute && el.getAttribute("aria-checked") === "true" ? true
        : el.getAttribute && el.getAttribute("aria-checked") === "false" ? false : null);
    return { tag, type, role, name, checked };
  })()`;
}

export class HumanSessionConflict extends Error {
  constructor(message = "此次人工等待已结束或页面已变化，请刷新任务后再操作。未重新排队。") {
    super(message);
  }
}

type HumanWait = HumanWaitWindow & {
  finish: (decision: HumanDecision) => void;
  pending?: Promise<unknown>;
};
type SessionEntry = {
  session: IBrowserSession;
  handedOff: boolean;
  lastInputAt: number;
  wakeStreams: Set<() => void>;
  humanTrace: HumanTraceEvent[];
  lastFocus: HumanFocusMeta | null;
};

/**
 * Background scheduler: runs queued jobs with fixed concurrency (one job per site at a time),
 * retries tool failures with backoff, and re-verifies submitted links on schedule.
 */
export class LinkRunner {
  private store: LinkStore | null = null;
  private readonly active = new Map<string, { cancelled: boolean; abortController: AbortController; channel: DispatchChannel; startedAt: number }>();
  /** 全局手动暂停期间仍允许单独放行执行的指定任务 ID 集合，绝不解开全局总开关 */
  private readonly bypassJobIds = new Set<string>();
  /** Jobs parked until a person handles their page; they keep their browser tab but free their concurrency slot. */
  private readonly waiting = new Map<string, HumanWait>();
  /** Active browser sessions for running or human-waiting jobs, used for live viewport streaming & input. */
  private readonly sessions = new Map<string, SessionEntry>();
  private shuttingDown = false;
  private static readonly MAX_WAITING = Number(process.env.PUBLISH_MAX_HUMAN_WAITS ?? 5);
  private static readonly BYPASS_META_KEY = "runner_bypass_job_ids";
  private static readonly CHANNEL_CONFIG_META_KEY = "runner_channel_config";
  private timer: NodeJS.Timeout | null = null;
  private lastMaintenance = 0;
  private lastAutoEnqueue = 0;
  private lastEvidencePrune = 0;
  private lastCloudPull = 0;
  private lastCloudPush = 0;
  private lastSpaceSweep = 0;
  private spaceSweepRunning = false;
  private lastGoogleCheck = 0;
  private nextEgoProcessCheck = 0;
  private googleCheck: Promise<void> | null = null;
  private verifying = false;
  private enabled = process.env.PUBLISH_RUNNER_ENABLED !== "false";
  /** Why the runner stopped by itself (empty balance etc.); shown in the UI until a person resumes it. */
  private readonly pauses = new Map<"balance" | "auth" | "model" | "google" | "ego", string>();
  private get pausedKind() {
    return (["google", "auth", "balance", "model", "ego"] as const).find((kind) => this.pauses.has(kind)) ?? null;
  }
  private get pausedReason(): string | null {
    return this.pausedKind ? this.pauses.get(this.pausedKind)! : null;
  }
  private set pausedReason(reason: string) {
    if (this.pausedKind) this.pauses.set(this.pausedKind, reason);
  }
  private resumeIfReady() {
    const saved = this.store?.getMeta("runner_enabled");
    this.enabled = !this.pauses.size && (saved == null ? process.env.PUBLISH_RUNNER_ENABLED !== "false" : saved !== "0" && saved !== "false");
    if (this.enabled) void this.tick();
  }
  private egoPauseCause: "busy" | "closed" | null = null;
  private consecutiveEgoErrors = 0;
  private consecutiveModelErrors = 0;
  private egoAutoResumeCount = 0;
  private egoLastAutoResumedAt = 0;
  private egoProbeAttempt = 0;
  private egoNextProbeAt: number | null = null;
  private egoProbing = false;
  /** 单任务因操作超时放回队列的次数，防止某个异常页面触发死循环重试 */
  private readonly jobTimeoutRequeues = new Map<string, number>();
  /** 单任务超时放回后的短冷却截止时间（ms），避免同一慢站原地反复撞车 */
  private readonly jobCooldownUntil = new Map<string, number>();
  private static readonly MAX_EGO_AUTO_RESUMES = 3;

  private modelErrorPauseThreshold(): number {
    const n = Number(process.env.PUBLISH_MODEL_ERROR_PAUSE_THRESHOLD ?? 3);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
  }

  private modelErrorCooldownMs(): number {
    const n = Number(process.env.PUBLISH_MODEL_ERROR_COOLDOWN_MS ?? 10_000);
    return Number.isFinite(n) && n >= 0 ? n : 10_000;
  }

  private pageTimeoutCooldownMs(): number {
    const n = Number(process.env.PUBLISH_PAGE_TIMEOUT_COOLDOWN_MS ?? 60_000);
    return Number.isFinite(n) && n >= 0 ? n : 60_000;
  }

  private egoAutoResumeDelaysMs(): number[] {
    const raw = process.env.PUBLISH_EGO_AUTO_RESUME_DELAYS_MS;
    if (raw) {
      const parsed = raw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
      if (parsed.length) return parsed;
    }
    return [60_000, 180_000, 300_000];
  }

  private egoStableWindowMs(): number {
    const n = Number(process.env.PUBLISH_EGO_STABLE_WINDOW_MS ?? 5 * 60_000);
    return Number.isFinite(n) && n > 0 ? n : 5 * 60_000;
  }

  private activeCooldownJobIds(): string[] {
    const now = Date.now();
    const active: string[] = [];
    for (const [id, until] of this.jobCooldownUntil.entries()) {
      if (until <= now) this.jobCooldownUntil.delete(id);
      else active.push(id);
    }
    return active;
  }
  private channelConfig: RunnerChannelConfig = {
    httpConcurrency: Math.max(1, Math.min(100, Number(process.env.PUBLISH_HTTP_CONCURRENCY ?? 50))),
    egoFastConcurrency: Math.max(1, Math.min(10, Number(process.env.PUBLISH_EGO_FAST_CONCURRENCY ?? process.env.PUBLISH_CONCURRENCY ?? 3))),
    egoInteractiveConcurrency: Math.max(1, Math.min(6, Number(process.env.PUBLISH_EGO_INTERACTIVE_CONCURRENCY ?? 2))),
  };
  private readonly channelStats: Record<DispatchChannel, { completed: number; degraded: number; totalMs: number }> = {
    http: { completed: 0, degraded: 0, totalMs: 0 },
    ego_fast: { completed: 0, degraded: 0, totalMs: 0 },
    ego_interactive: { completed: 0, degraded: 0, totalMs: 0 },
  };

  get concurrency(): number {
    return this.channelConfig.egoFastConcurrency + this.channelConfig.egoInteractiveConcurrency;
  }

  private loadChannelConfig(store: LinkStore) {
    const raw = store.getMeta(LinkRunner.CHANNEL_CONFIG_META_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<RunnerChannelConfig>;
      if (Number.isFinite(parsed.httpConcurrency)) {
        this.channelConfig.httpConcurrency = Math.max(1, Math.min(100, Math.floor(parsed.httpConcurrency!)));
      }
      if (Number.isFinite(parsed.egoFastConcurrency)) {
        this.channelConfig.egoFastConcurrency = Math.max(1, Math.min(10, Math.floor(parsed.egoFastConcurrency!)));
      }
      if (Number.isFinite(parsed.egoInteractiveConcurrency)) {
        this.channelConfig.egoInteractiveConcurrency = Math.max(1, Math.min(6, Math.floor(parsed.egoInteractiveConcurrency!)));
      }
    } catch { /* ignore invalid saved config */ }
  }

  setChannelConfig(patch: Partial<RunnerChannelConfig>) {
    if (patch.httpConcurrency !== undefined && Number.isFinite(patch.httpConcurrency)) {
      this.channelConfig.httpConcurrency = Math.max(1, Math.min(100, Math.floor(patch.httpConcurrency)));
    }
    if (patch.egoFastConcurrency !== undefined && Number.isFinite(patch.egoFastConcurrency)) {
      this.channelConfig.egoFastConcurrency = Math.max(1, Math.min(10, Math.floor(patch.egoFastConcurrency)));
    }
    if (patch.egoInteractiveConcurrency !== undefined && Number.isFinite(patch.egoInteractiveConcurrency)) {
      this.channelConfig.egoInteractiveConcurrency = Math.max(1, Math.min(6, Math.floor(patch.egoInteractiveConcurrency)));
    }
    this.store?.setMeta(LinkRunner.CHANNEL_CONFIG_META_KEY, JSON.stringify(this.channelConfig));
    if (this.enabled || this.bypassJobIds.size > 0) void this.tick();
    return this.status();
  }

  private activeCountFor(channel: DispatchChannel): number {
    let count = 0;
    for (const [id, entry] of this.active.entries()) {
      if (entry.channel === channel && !this.waiting.has(id)) count += 1;
    }
    return count;
  }

  async start(storeOverride?: LinkStore) {
    this.shuttingDown = false;
    if (storeOverride) this.store = storeOverride;
    if (this.timer) return;
    this.store ??= (await getSeoDatabase()).links;
    this.loadChannelConfig(this.store);
    const saved = this.store.getMeta("runner_enabled");
    if (saved === "0" || saved === "false") this.enabled = false;
    else if (saved === "1" || saved === "true") this.enabled = true;
    this.bindReplenishHook(this.store);
    const recovered = this.recoverOnStartup(this.store);
    if (recovered.count) console.log(`[linkbuilder] 恢复 ${recovered.count} 个中断任务`);
    resumeSiteIntake(this.store);
    // 启动时在后台登记本机并同步公共库，断网也不会延迟本地调度器就绪。
    if (cloudSync.canPull) {
      this.lastCloudPull = Date.now();
      void cloudSync.pull(this.store).catch((error: unknown) => {
        console.warn(`[linkbuilder] 云端共享库首次拉取失败（不影响本地运行）：${error instanceof Error ? error.message : String(error)}`);
      });
    }
    this.timer = setInterval(() => void this.tick(), 3000);
    if (this.enabled || this.bypassJobIds.size > 0) void this.tick();
    else void this.keepGoogleAlive(true);
    // 仅当 Ego 桥接已在运行且调度器未暂停时才做启动清理，绝不在冷启动/暂停时强行拉起 Ego Lite
    if (this.enabled && browserManager.supportsSpaceManagement && browserManager.isBridgeRunning?.() && process.env.PUBLISH_EGO_AUTO_CLEANUP !== "false") {
      setTimeout(() => void this.sweepZombieSpaces("startup"), 2500).unref();
    }
  }

  /** 空间号可能被复用。仅展示同时命中本次快照的会话与空间的任务，池内可有多个标签。 */
  describeSpace(item: EgoSpaceInfo) {
    const ids = new Set(item.kind === "pool" ? item.sessionIds ?? [] : item.sessionId ? [item.sessionId] : []);
    const jobs: { id: string; sourceHost: string; kind: string }[] = [];
    if (item.managed && (item.status === "active" || item.status === "waiting_human")) {
      for (const [id, { session }] of this.sessions) {
        if (!session.sessionId || !ids.has(session.sessionId) || session.spaceId !== item.spaceId) continue;
        const job = this.store?.getJob(id);
        if (job) jobs.push({ id, sourceHost: job.sourceHost, kind: job.kind });
      }
    }
    const job = jobs.length === 1 ? jobs[0] : null;
    const task = job && item.kind === "task" ? job : null;
    return {
      ...item,
      ...(task ? {
        name: formatManagedSpaceName("task", task.sourceHost, item.name.match(/#([\w-]+)$/)?.[1]),
        label: task.sourceHost,
        purpose: `${task.kind === "explore" ? "探索" : task.kind === "article" ? "发文" : "发布"} · ${task.sourceHost}`,
      } : {}),
      jobs, jobId: job?.id ?? null, jobSourceHost: job?.sourceHost ?? null, jobKind: job?.kind ?? null,
    };
  }

  /** 扫描并自动回收不在当前活跃托管表中的 Ego 僵尸窗口（仅当 Ego 桥接已连接时执行，绝不冷拉起 Ego） */
  async sweepZombieSpaces(trigger: "startup" | "periodic" = "periodic") {
    if (!browserManager.supportsSpaceManagement || this.spaceSweepRunning) return;
    if (process.env.PUBLISH_EGO_AUTO_CLEANUP === "false") return;
    if (browserManager.isBridgeRunning && !browserManager.isBridgeRunning()) return;
    this.spaceSweepRunning = true;
    this.lastSpaceSweep = Date.now();
    try {
      const res = await browserManager.cleanupZombieSpaces({ includePinned: false, waitForCreating: false });
      if (res.cleaned > 0 || res.failed.length > 0) {
        const tag = trigger === "startup" ? "启动清理" : "定期巡检";
        console.log(
          `[linkbuilder] Ego 窗口${tag}：回收僵尸窗口 ${res.cleaned} 个` +
            (res.failed.length ? `，${res.failed.length} 个未关闭` : "") +
            `（剩余活跃 ${res.summary.active + res.summary.waitingHuman} / 僵尸 ${res.summary.zombie}）`,
        );
      }
    } catch (err) {
      // 启动阶段若 Ego Lite 尚未打开，静默跳过不影响主调度器
      if (trigger === "startup") {
        console.warn(`[linkbuilder] Ego 窗口启动清理跳过：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.spaceSweepRunning = false;
    }
  }

  /** 进程退出前优雅回收本服务托管的所有浏览器会话与 Ego 窗口 */
  async shutdown() {
    this.shuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const wait of this.waiting.values()) wait.finish("resolved");
    await browserManager.close().catch(() => undefined);
    await drainBoostJudgments();
  }

  private persistBypassJobIds() {
    this.store?.setMeta(LinkRunner.BYPASS_META_KEY, JSON.stringify([...this.bypassJobIds]));
  }

  private loadBypassJobIds(store: LinkStore) {
    const raw = store.getMeta(LinkRunner.BYPASS_META_KEY);
    if (!raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      store.setMeta(LinkRunner.BYPASS_META_KEY, "[]");
      return;
    }
    if (!Array.isArray(parsed)) {
      store.setMeta(LinkRunner.BYPASS_META_KEY, "[]");
      return;
    }
    let changed = false;
    const batchStatusCache = new Map<string, string | null>();
    for (const item of parsed) {
      if (typeof item !== "string" || !item) {
        changed = true;
        continue;
      }
      const job = store.getJob(item);
      if (!job || job.status !== "queued") {
        changed = true;
        continue;
      }
      if (!batchStatusCache.has(job.batchId)) {
        batchStatusCache.set(job.batchId, store.getBatch(job.batchId)?.status ?? null);
      }
      if (batchStatusCache.get(job.batchId) !== "running") {
        changed = true;
        continue;
      }
      this.bypassJobIds.add(item);
    }
    if (changed) this.persistBypassJobIds();
  }

  /** 启动时恢复中断任务，并在全局暂停期间保留/恢复可安全重跑的临时放行任务。 */
  recoverOnStartup(store: LinkStore): { count: number; requeuedIds: string[] } {
    this.store = store;
    const recovered = store.recoverInterruptedDetails();
    if (!this.enabled && !this.pausedKind) {
      this.loadBypassJobIds(store);
      const batchStatusCache = new Map<string, string | null>();
      for (const id of recovered.requeuedIds) {
        const job = store.getJob(id);
        if (!job || job.status !== "queued") continue;
        if (!batchStatusCache.has(job.batchId)) {
          batchStatusCache.set(job.batchId, store.getBatch(job.batchId)?.status ?? null);
        }
        if (batchStatusCache.get(job.batchId) === "running") {
          this.bypassJobIds.add(id);
        }
      }
      if (this.bypassJobIds.size > 0) this.persistBypassJobIds();
    } else if (this.enabled) {
      this.bypassJobIds.clear();
      this.persistBypassJobIds();
    }
    return recovered;
  }

  private bindReplenishHook(store: LinkStore) {
    store.setOnBatchReplenished((jobIds, runWhilePaused) => {
      if (!jobIds.length) return;
      if (runWhilePaused && !this.enabled) {
        this.allowWhilePaused(jobIds);
      } else if (this.enabled) {
        void this.tick();
      }
    });
  }

  /** 测试辅助：仅挂载 store 不起定时器 */
  attachStoreForTest(store: LinkStore) {
    this.store = store;
    this.loadChannelConfig(store);
    this.bindReplenishHook(store);
    const saved = store.getMeta("runner_enabled");
    if (saved === "0" || saved === "false") this.enabled = false;
    else if (saved === "1" || saved === "true") this.enabled = true;
    if (!this.enabled) this.loadBypassJobIds(store);
  }

  setEnabled(enabled: boolean) {
    // Google 必须先通过 afterGoogleLogin 的会话检查。手动恢复只解除当前提示的故障。
    if (enabled && this.pausedKind === "google") return this.status();
    if (enabled && this.pausedKind) this.pauses.delete(this.pausedKind);
    this.enabled = enabled && !this.pauses.size;
    this.store?.setMeta("runner_enabled", enabled ? "1" : "0");
    this.bypassJobIds.clear();
    this.persistBypassJobIds();
    if (this.enabled) {
      this.egoPauseCause = null;
      this.consecutiveEgoErrors = 0;
      this.consecutiveModelErrors = 0;
      this.egoAutoResumeCount = 0;
      this.egoLastAutoResumedAt = 0;
      this.egoProbeAttempt = 0;
      this.egoNextProbeAt = null;
      this.jobTimeoutRequeues.clear();
      this.jobCooldownUntil.clear();
      void this.tick();
    } else if (!enabled) {
      this.egoPauseCause = null;
      this.egoNextProbeAt = null;
      this.egoProbeAttempt = 0;
    }
    return this.status();
  }

  /**
   * 全局手动暂停期间，单独把用户显式触发/重试的指定任务加入临时白名单执行；
   * 全局总开关保持 paused，不会解开队列里的其他任务，也不会触发每日自动发。
   */
  allowWhilePaused(jobIds: string | string[]): boolean {
    const ids = [...new Set((Array.isArray(jobIds) ? jobIds : [jobIds]).filter(Boolean))];
    if (!ids.length) return false;
    for (const id of ids) this.jobCooldownUntil.delete(id);
    if (this.enabled) {
      void this.tick();
      return false;
    }
    if (this.pausedKind || browserManager.status().manualLogin) return false;
    for (const id of ids) this.bypassJobIds.add(id);
    this.persistBypassJobIds();
    void this.tick();
    return true;
  }

  /** Stops picking up work and tells the user what to fix. Jobs already running finish on their own. */
  private pause(kind: "balance" | "auth" | "model" | "google" | "ego", reason: string) {
    this.enabled = false;
    this.pauses.set(kind, reason);
    console.error(`[linkbuilder] ${reason}`);
  }

  /** Ego 相关暂停：区分「进程已退出（绝不自动拉起）」与「建窗超时/繁忙（按退避自动健康探测并尝试恢复）」 */
  private pauseEgo(cause: "busy" | "closed", baseReason: string) {
    if (this.egoAutoResumeCount > 0 && this.egoLastAutoResumedAt > 0 && Date.now() - this.egoLastAutoResumedAt >= this.egoStableWindowMs()) {
      this.egoAutoResumeCount = 0;
      this.egoLastAutoResumedAt = 0;
    }
    if (cause === "busy" && this.egoPauseCause === "closed") return;
    this.egoPauseCause = cause;
    if (cause === "closed") {
      this.egoNextProbeAt = null;
      this.egoProbeAttempt = 0;
      this.pause("ego", baseReason);
      return;
    }
    if (this.egoAutoResumeCount >= LinkRunner.MAX_EGO_AUTO_RESUMES) {
      this.egoNextProbeAt = null;
      this.egoProbeAttempt = 0;
      this.pause(
        "ego",
        `Ego Lite 连续自动恢复 ${LinkRunner.MAX_EGO_AUTO_RESUMES} 次后仍频繁出现建窗超时或繁忙，已停止自动恢复。请确认 Ego 状态或调低并发后手动点「恢复执行」。`,
      );
      return;
    }
    const delays = this.egoAutoResumeDelaysMs();
    const delayMs = delays[Math.min(this.egoAutoResumeCount, delays.length - 1)];
    this.egoProbeAttempt = 0;
    this.egoNextProbeAt = Date.now() + delayMs;
    const sec = Math.max(1, Math.round(delayMs / 1000));
    this.pause(
      "ego",
      `${baseReason}（约 ${sec} 秒后将自动健康探测并尝试恢复，第 ${this.egoAutoResumeCount + 1}/${LinkRunner.MAX_EGO_AUTO_RESUMES} 次）`,
    );
  }

  /** 对因 Ego 繁忙/建窗超时暂停的调度器执行轻量健康探测，通过后自动清理僵尸窗口并恢复调度 */
  async tryAutoRecoverEgo(
    probeHealth: () => Promise<{ ok: boolean; bridgeRunning: boolean; reason?: string }> = () => browserManager.probeHealth(),
  ): Promise<boolean> {
    if (this.pausedKind !== "ego" || this.egoPauseCause !== "busy" || this.egoProbing) return false;
    this.egoProbing = true;
    try {
      const probe = await probeHealth();
      // 探测期间状态可能已被人工改动
      if (this.pausedKind !== "ego" || this.egoPauseCause !== "busy") return false;
      if (!probe.ok) {
        if (!probe.bridgeRunning) {
          this.egoPauseCause = "closed";
          this.egoNextProbeAt = null;
          this.egoProbeAttempt = 0;
          this.pausedReason = "自动探测发现 Ego Lite 已退出或桥接未运行，已停止自动恢复（绝不强行拉起 Ego）。准备好后请手动点「恢复执行」。";
          console.warn(`[linkbuilder] ${this.pausedReason}`);
          return false;
        }
        const delays = this.egoAutoResumeDelaysMs();
        this.egoProbeAttempt += 1;
        if (this.egoProbeAttempt >= delays.length) {
          this.egoNextProbeAt = null;
          this.pausedReason = `Ego Lite 连续 ${this.egoProbeAttempt} 次自动健康探测仍无响应（${probe.reason ?? "超时"}），已停止自动恢复。请确认 Ego 状态或调低并发后手动点「恢复执行」。`;
          console.warn(`[linkbuilder] ${this.pausedReason}`);
          return false;
        }
        const nextDelay = delays[this.egoProbeAttempt];
        this.egoNextProbeAt = Date.now() + nextDelay;
        const sec = Math.max(1, Math.round(nextDelay / 1000));
        this.pausedReason = `Ego Lite 仍较繁忙（${probe.reason ?? "健康探测未通过"}），将在约 ${sec} 秒后再次自动探测恢复，也可手动点「恢复执行」。`;
        console.warn(`[linkbuilder] ${this.pausedReason}`);
        return false;
      }
      await this.sweepZombieSpaces("periodic").catch(() => undefined);
      if (this.pausedKind !== "ego" || this.egoPauseCause !== "busy") return false;
      this.egoAutoResumeCount += 1;
      this.egoLastAutoResumedAt = Date.now();
      this.egoPauseCause = null;
      this.egoProbeAttempt = 0;
      this.egoNextProbeAt = null;
      this.pauses.delete("ego");
      this.consecutiveEgoErrors = 0;
      this.resumeIfReady();
      if (!this.enabled) return false;
      console.log(
        `[linkbuilder] Ego Lite 健康探测通过，已自动恢复调度（第 ${this.egoAutoResumeCount}/${LinkRunner.MAX_EGO_AUTO_RESUMES} 次自动恢复）`,
      );
      return true;
    } finally {
      this.egoProbing = false;
    }
  }

  /**
   * The person finished the Google login in the manual window. Resume only when a Google session is really there,
   * and give back the jobs that were stopped for lack of it.
   */
  async afterGoogleLogin(state: GoogleSessionState) {
    this.lastGoogleCheck = Date.now();
    if (state !== "ok") {
      const reason = state === "signed_out"
        ? "Google 账号页仍要求登录。请在专用浏览器完成登录，再点确认。"
        : "暂时无法确认 Google 登录状态。请检查网络、浏览器和账号验证，再点「恢复全部项目」重试。";
      if (this.pausedKind === "google") this.pausedReason = reason;
      else if (this.enabled) this.pause("google", reason);
      return { googleSession: state, loggedIn: false, resumed: false, requeued: 0 };
    }
    const requeued = this.store?.requeueGoogleSignedOutJobs() ?? 0;
    if (this.pausedKind === "google") {
      this.pauses.delete("google");
      this.resumeIfReady();
    }
    return { googleSession: state, loggedIn: true, resumed: this.enabled, requeued };
  }

  cancel(jobId: string) {
    if (this.bypassJobIds.delete(jobId)) this.persistBypassJobIds();
    const run = this.active.get(jobId);
    if (run) {
      run.cancelled = true;
      run.abortController.abort();
    }
    this.waiting.get(jobId)?.finish("abandon");
    return Boolean(run);
  }

  /** Returns a promise that settles when a person answers, or null when too many jobs are already parked. */
  private waitForHuman = (jobId: string, window: HumanWaitWindow): Promise<HumanDecision> | null => {
    if (this.shuttingDown || this.waiting.has(jobId) || this.waiting.size >= LinkRunner.MAX_WAITING) return null;
    return new Promise((resolve) => {
      const wait: HumanWait = {
        since: window.since, expiresAt: window.expiresAt,
        finish: (decision) => {
          if (this.waiting.get(jobId) !== wait) return;
          clearTimeout(timer);
          this.waiting.delete(jobId);
          resolve(decision);
        },
      };
      const timer = setTimeout(() => wait.finish("timeout"), Math.max(0, Date.parse(wait.expiresAt) - Date.now()));
      this.waiting.set(jobId, wait);
    });
  };

  private onSession = (jobId: string, session: IBrowserSession | null) => {
    if (session) {
      this.sessions.set(jobId, { session, handedOff: false, lastInputAt: 0, wakeStreams: new Set(), humanTrace: [], lastFocus: null });
    } else {
      this.resumeHuman(jobId, "resolved");
      this.wakeJobStreams(jobId);
      this.sessions.delete(jobId);
    }
  };

  /** 其他操作已结单或重排，唤醒旧会话去收尾，绝不恢复旧动作。 */
  resumeHuman(jobId: string, decision: "resolved") {
    const wait = this.waiting.get(jobId);
    if (!wait) return false;
    wait.finish(decision);
    return true;
  }

  /** 输入、移交和继续按同一轮次串行执行，禁止前一轮迟到的操作落入新的会话。 */
  private async withHumanSession<T>(jobId: string, since: string | undefined,
    operation: (entry: SessionEntry, wait: HumanWait, check: () => void) => Promise<T>) {
    const wait = this.waiting.get(jobId);
    const entry = this.sessions.get(jobId);
    if (!wait || !entry || (since !== undefined && since !== wait.since)) throw new HumanSessionConflict();
    const check = () => {
      if (this.waiting.get(jobId) !== wait || this.sessions.get(jobId) !== entry || Date.parse(wait.expiresAt) <= Date.now()) {
        throw new HumanSessionConflict();
      }
    };
    const current = (wait.pending ?? Promise.resolve()).then(() => {
      check();
      return operation(entry, wait, check);
    });
    wait.pending = current;
    try {
      return await current;
    } finally {
      if (wait.pending === current) delete wait.pending;
    }
  }

  async answerHuman(store: LinkStore, jobId: string, input: { action: "continue" | "abandon" | "verify-only"; since?: string; requeue?: boolean }) {
    const job = store.getJob(jobId);
    if (!job || job.status !== "needs_human") throw new HumanSessionConflict();
    const { action, since, requeue } = input;
    const hint = job.content?.human as { since?: string } | undefined;
    if (since !== undefined && since !== hint?.since) throw new HumanSessionConflict();
    if (!this.waiting.has(jobId)) {
      if (since !== undefined || hint || this.sessions.has(jobId) || (action === "continue" && !requeue)) throw new HumanSessionConflict();
      if (action === "verify-only") return { ...store.markManualSubmission(jobId), resumed: false, requeued: false, verifyOnly: true };
      if (action === "continue" && job.submissionIntentAt) throw new HumanSessionConflict("已记录提交意图，请核验，不能直接重新排队。");
      const result = store.resolveHumanWithoutSession(jobId, action);
      if (action === "continue") this.allowWhilePaused(jobId);
      return { ...result, resumed: false, requeued: action === "continue" };
    }
    if (requeue || !hint?.since) throw new HumanSessionConflict();
    return this.withHumanSession(jobId, hint.since, async (entry, wait, check) => {
      if (action === "continue") {
        // 收回控制失败时不要消耗等待轮次，用户可以在原现场重试。
        await entry.session.takeOver?.();
        check();
        entry.handedOff = false;
      }
      const latest = store.getJob(jobId);
      if (latest?.status !== "needs_human" || (latest.content?.human as { since?: string } | undefined)?.since !== wait.since) throw new HumanSessionConflict();
      if (action === "verify-only") {
        try {
          const result = store.markManualSubmission(jobId);
          return { ...result, resumed: false, requeued: false, verifyOnly: true };
        } finally {
          // 事务若已提交但立即落盘失败，仍要关闭旧现场，不能再次执行旧动作。
          if (store.getJob(jobId)?.status !== "needs_human") wait.finish("resolved");
        }
      }
      wait.finish(action === "continue" ? "resumed" : "abandon");
      return { ...latest, resumed: action === "continue", requeued: false };
    });
  }

  async liveInfo(jobId: string) {
    const entry = this.sessions.get(jobId);
    const active = Boolean(entry);
    const interactive = Boolean(entry && this.waiting.has(jobId));
    const handedOff = Boolean(entry?.handedOff);
    const supportsLive = Boolean(entry?.session.frameJpeg && entry?.session.input);
    let url = "";
    let cssWidth = 1280;
    let cssHeight = 800;
    if (entry && !handedOff) {
      url = await entry.session.currentUrl().catch(() => "");
      const vp = await entry.session
        .evalString<{ width?: number; height?: number }>("({ width: innerWidth, height: innerHeight })")
        .catch(() => null);
      if (vp?.width && vp?.height) {
        cssWidth = vp.width;
        cssHeight = vp.height;
      }
    }
    return { active, interactive, handedOff, supportsLive, url, cssWidth, cssHeight };
  }

  isJobLive(jobId: string): boolean {
    const entry = this.sessions.get(jobId);
    return Boolean(entry && !entry.handedOff);
  }

  lastJobInputAt(jobId: string): number {
    return this.sessions.get(jobId)?.lastInputAt ?? 0;
  }

  waitForJobFrame(jobId: string, ms: number): Promise<void> {
    const entry = this.sessions.get(jobId);
    if (!entry || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        entry.wakeStreams.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      entry.wakeStreams.add(finish);
    });
  }

  private wakeJobStreams(jobId: string) {
    const entry = this.sessions.get(jobId);
    if (!entry) return;
    for (const wake of [...entry.wakeStreams]) wake();
  }

  async jobFrameJpeg(jobId: string, quality = 55): Promise<Buffer> {
    const entry = this.sessions.get(jobId);
    if (!entry) throw new Error("任务浏览器会话不存在或已结束");
    if (entry.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    if (!entry.session.frameJpeg) throw new Error("当前驱动不支持实时画面");
    const buf = await entry.session.frameJpeg(quality);
    if (!buf?.length) throw new Error("取帧失败");
    return buf;
  }

  async jobInput(jobId: string, events: unknown[], pace = false, since?: string) {
    return this.withHumanSession(jobId, since, (entry, _wait, check) => this.sendHumanInput(jobId, entry, events, pace, check));
  }

  private async sendHumanInput(jobId: string, entry: SessionEntry, events: unknown[], pace: boolean, check: () => void) {
    if (entry.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    entry.lastInputAt = Date.now();
    this.wakeJobStreams(jobId);

    for (const raw of Array.isArray(events) ? events : []) {
      const ev = raw as Record<string, unknown>;
      if (ev.kind === "mouse" && ev.type === "mousePressed") {
        entry.lastFocus = null;
        const probe = await Promise.race([
          entry.session
            .evalString<{ tag: string; type: string; role: string; name: string; checked: boolean | null } | null>(
              probeElementScript(Number(ev.x) || 0, Number(ev.y) || 0),
            )
            .catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 60)),
        ]);
        if (probe) {
          entry.lastFocus = { tag: probe.tag, type: probe.type, role: probe.role, name: probe.name };
          if (entry.humanTrace.length < 60) {
            entry.humanTrace.push({
              kind: "click",
              at: Date.now(),
              tag: probe.tag,
              type: probe.type,
              role: probe.role,
              name: probe.name,
              checked: probe.checked === null ? null : !probe.checked,
            });
          }
        }
      } else if (ev.kind === "text" && ev.text) {
        appendHumanTextEvent(entry.humanTrace, entry.lastFocus, String(ev.text));
      } else if (ev.kind === "key" && ["Tab", "Enter", "Escape"].includes(String(ev.key))) {
        entry.lastFocus = null;
        if (ev.type === "rawKeyDown" && ev.key === "Enter" && entry.humanTrace.length < 60) {
          entry.humanTrace.push({ kind: "press", at: Date.now(), key: "Enter" });
        }
      }
    }

    const res = await dispatchSessionInput(entry.session, events, pace, check);
    entry.lastInputAt = Date.now();
    this.wakeJobStreams(jobId);
    return res;
  }

  startHumanTrace = (jobId: string) => {
    const entry = this.sessions.get(jobId);
    if (!entry) return;
    entry.humanTrace = [];
    entry.lastFocus = null;
  };

  takeHumanTrace = (jobId: string): HumanTraceEvent[] => {
    const entry = this.sessions.get(jobId);
    if (!entry) return [];
    const trace = entry.humanTrace;
    entry.humanTrace = [];
    entry.lastFocus = null;
    return trace;
  };

  async handOffJob(jobId: string, since?: string) {
    return this.withHumanSession(jobId, since, async (entry, _wait, check) => {
      await entry.session.bringToFront();
      check();
      await entry.session.handOff?.();
      check();
      entry.handedOff = true;
      entry.lastFocus = null;
      this.wakeJobStreams(jobId);
      if (entry.humanTrace.length < 60) {
        entry.humanTrace.push({ kind: "desktop_handoff", at: Date.now() });
      }
      return { handedOff: true };
    });
  }

  async takeOverJob(jobId: string, since?: string) {
    await this.withHumanSession(jobId, since, async (entry, _wait, check) => {
      await entry.session.takeOver?.();
      check();
      entry.handedOff = false;
      entry.lastFocus = null;
    });
    return await this.liveInfo(jobId);
  }

  status() {
    const channelSummary = (ch: DispatchChannel, limit: number) => {
      const s = this.channelStats[ch];
      return {
        concurrency: limit,
        active: this.activeCountFor(ch),
        completed: s.completed,
        degraded: s.degraded,
        avgMs: s.completed > 0 ? Math.round(s.totalMs / s.completed) : 0,
      };
    };
    return {
      enabled: this.enabled,
      pausedReason: this.pausedReason,
      pausedKind: this.pausedKind,
      egoNextProbeAt: this.egoNextProbeAt,
      egoAutoResumeCount: this.egoAutoResumeCount,
      bypassQueued: this.bypassJobIds.size,
      concurrency: this.concurrency,
      channels: {
        http: channelSummary("http", this.channelConfig.httpConcurrency),
        ego_fast: channelSummary("ego_fast", this.channelConfig.egoFastConcurrency),
        ego_interactive: channelSummary("ego_interactive", this.channelConfig.egoInteractiveConcurrency),
      },
      prefetch: contentPrefetcher.stats(),
      running: [...this.active.keys()].filter((id) => !this.waiting.has(id)),
      waiting: [...this.waiting.keys()],
      waitingRounds: [...this.waiting].map(([jobId, wait]) => ({ jobId, since: wait.since })),
      verifying: this.verifying,
      browser: browserManager.status(),
    };
  }

  private async tick() {
    if (this.shuttingDown) return;
    const store = this.store;
    if (!store) return;
    // Public-link checks use a separate cookie-less browser, so they continue while publishing is paused.
    if (Date.now() - this.lastMaintenance > 60_000) {
      this.lastMaintenance = Date.now();
      if (this.pausedKind !== "ego") {
        store.autoRequeueFailed(maxJobAttempts());
        void this.verifyDue(store);
      }
      if (Date.now() - this.lastEvidencePrune > 6 * 3600_000) {
        this.lastEvidencePrune = Date.now();
        const pruned = pruneEvidenceDirectory(EVIDENCE_DIR, (jobId) => {
          const j = store.getJob(jobId);
          return j ? { status: j.status, updatedAt: j.updatedAt } : null;
        });
        if (pruned.removed > 0) {
          console.log(`[linkbuilder] 已自动清理过期临时证据文件 ${pruned.removed} 个`);
        }
      }
    }
    // 公共库同步独立于发布队列。未确认的贡献留在数据库，下次调度继续。
    if (cloudSync.configured && Date.now() - this.lastCloudPush >= 10_000) {
      this.lastCloudPush = Date.now();
      void cloudSync.flushSiteQueue(store).catch(() => undefined);
    }
    // 云端共享库每 2 分钟自动增量拉取一次（即使本地发送已暂停也能及时同步他人新增站点与经验）
    if (cloudSync.canPull && Date.now() - this.lastCloudPull > 120_000) {
      this.lastCloudPull = Date.now();
      void cloudSync.pull(store).catch(() => undefined);
    }
    // 定期巡检 Ego 窗口，自动清理僵尸窗口（默认每 2 分钟一次，暂停期间也照常维护）
    const sweepIntervalMs = Math.max(30_000, Number(process.env.PUBLISH_EGO_SWEEP_SECONDS ?? 120) * 1000);
    if (Date.now() - this.lastSpaceSweep > sweepIntervalMs) {
      this.lastSpaceSweep = Date.now();
      if (browserManager.supportsSpaceManagement && process.env.PUBLISH_EGO_AUTO_CLEANUP !== "false") {
        void this.sweepZombieSpaces("periodic");
      }
    }
    if (browserManager.status().manualLogin) return;
    if (
      this.pausedKind === "ego" &&
      this.egoPauseCause === "busy" &&
      this.egoNextProbeAt !== null &&
      Date.now() >= this.egoNextProbeAt &&
      !this.egoProbing
    ) {
      void this.tryAutoRecoverEgo();
      return;
    }
    const bypassOnly = !this.enabled;
    if (bypassOnly) {
      if (this.pausedKind || this.bypassJobIds.size === 0) return;
    } else {
      await this.keepGoogleAlive();
      if (!this.enabled || this.shuttingDown || browserManager.status().manualLogin) return;
      // 每日自动发滚动补给（每 45 秒检查一次：仅在未暂停且未达每日上限时补入一小批无人值守任务）
      if (Date.now() - this.lastAutoEnqueue > 45_000) {
        this.lastAutoEnqueue = Date.now();
        const added = store.enqueueAutoDailyJobs();
        if (added) console.log(`[linkbuilder] 每日自动发已补入 ${added} 个待发站点`);
      }
    }
    if (!bypassOnly) {
      // 启动后台异步正文预生成池：在浏览器打开前并行预生成回放/直调正文
      contentPrefetcher.kick(store);
    }

    const cleanupStaleBypass = () => {
      if (!bypassOnly || this.bypassJobIds.size === 0) return;
      let removed = false;
      for (const id of [...this.bypassJobIds]) {
        const bJob = store.getJob(id);
        if (!bJob || bJob.status !== "queued" || store.getBatch(bJob.batchId)?.status !== "running") {
          this.bypassJobIds.delete(id);
          removed = true;
        }
      }
      if (removed) this.persistBypassJobIds();
    };

    const scheduleRefill = () => {
      if (this.enabled || this.bypassJobIds.size > 0) {
        queueMicrotask(() => void this.tick());
      }
    };

    const dispatchChannel = (channel: DispatchChannel, limit: number) => {
      const slots = limit - this.activeCountFor(channel);
      if (slots <= 0) return;
      const jobs = store.claimNextJobs(slots, {
        channel,
        onlyJobIds: bypassOnly ? [...this.bypassJobIds] : undefined,
        // 重排接管中的任务时，等待原会话关闭后再认领同一任务。
        excludeJobIds: [...this.active.keys(), ...(bypassOnly ? [] : this.activeCooldownJobIds())],
      });
      for (const job of jobs) {
        if (this.bypassJobIds.delete(job.id)) this.persistBypassJobIds();
        const control = { cancelled: false, abortController: new AbortController(), channel, startedAt: Date.now() };
        this.active.set(job.id, control);

        if (channel === "http") {
          const template = store.getHttpTemplate(job.sourceHost);
          if (!template) {
            store.requeueFromHttpDegrade(job.id, "直调模板已停用");
            this.channelStats.http.degraded += 1;
            this.active.delete(job.id);
            scheduleRefill();
            continue;
          }
          void runHttpDirectJob(store, job, template, {
            cancelled: () => control.cancelled,
            signal: control.abortController.signal,
          })
            .then((res) => {
              if (res.status === "degraded") {
                this.channelStats.http.degraded += 1;
              } else {
                this.consecutiveModelErrors = 0;
                this.channelStats.http.completed += 1;
                this.channelStats.http.totalMs += Date.now() - control.startedAt;
              }
            })
            .catch((error: unknown) => {
              const current = store.getJob(job.id);
              if (current?.status !== "running") return;
              if (control.cancelled || error instanceof ModelUnavailableError || error instanceof ModelServiceError || current.submissionIntentAt) {
                this.handleJobError(store, job, control, error);
                return;
              }
              const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 240) : String(error);
              store.recordHttpTemplateOutcome(job.sourceHost, false);
              store.requeueFromHttpDegrade(job.id, `HTTP 异常：${msg}`);
              this.channelStats.http.degraded += 1;
            })
            .finally(() => {
              this.active.delete(job.id);
              scheduleRefill();
            });
          continue;
        }

        void runJob(store, job, { cancelled: () => control.cancelled }, {
          pooled: channel === "ego_fast",
          waitForHuman: this.waitForHuman,
          onSession: this.onSession,
          startHumanTrace: this.startHumanTrace,
          takeHumanTrace: this.takeHumanTrace,
        })
          .then(() => {
            this.consecutiveEgoErrors = 0;
            this.consecutiveModelErrors = 0;
            this.jobTimeoutRequeues.delete(job.id);
            this.jobCooldownUntil.delete(job.id);
            if (this.egoAutoResumeCount > 0 && this.egoLastAutoResumedAt > 0 && Date.now() - this.egoLastAutoResumedAt >= this.egoStableWindowMs()) {
              this.egoAutoResumeCount = 0;
              this.egoLastAutoResumedAt = 0;
            }
            this.channelStats[channel].completed += 1;
            this.channelStats[channel].totalMs += Date.now() - control.startedAt;
          })
          .catch((error: unknown) => {
            this.handleJobError(store, job, control, error);
          })
          .finally(() => {
            this.active.delete(job.id);
            scheduleRefill();
          });
      }
    };

    // 三通道独立派发：L1 纯 HTTP（50~100 并发）→ L2 Ego 常驻多 Tab 池（10~16 并发）→ L3 Ego 交互独立窗口（4~8 并发）
    dispatchChannel("http", this.channelConfig.httpConcurrency);
    dispatchChannel("ego_fast", this.channelConfig.egoFastConcurrency);
    dispatchChannel("ego_interactive", this.channelConfig.egoInteractiveConcurrency);
    cleanupStaleBypass();
  }

  /** 统一分类处理单任务异常：区分单站页面操作超时、Ego 建窗/并发池繁忙、Ego 进程退出等场景 */
  handleJobError(
    store: LinkStore,
    job: { id: string },
    control: { cancelled: boolean },
    error: unknown,
  ) {
    const message = error instanceof Error ? error.message.split("\n")[0].slice(0, 500) : String(error);
    const latestJob = store.getJob(job.id);
    if (!latestJob || ["live", "submitted", "cancelled", "uncertain"].includes(latestJob.status)) return;
    const hasSubmitIntent = Boolean(latestJob.submissionIntentAt);
    if (!control.cancelled && (error instanceof ModelUnavailableError || error instanceof GoogleSignedOutError)) {
      if (!hasSubmitIntent) {
        store.addEvent(job.id, `${error.message}，任务已放回队列`, "warn");
        store.updateJob(job.id, { status: "queued", stage: "", reason: null, refundAttempt: true });
      } else {
        store.updateJob(job.id, { status: "uncertain", stage: "待核实", reason: message, nextCheckAt: new Date(Date.now() + 300_000).toISOString() });
      }
      if (error instanceof GoogleSignedOutError) {
        this.pause("google", "专用浏览器没有登录 Google，已暂停全部任务（需要 Google 登录的站点无法继续）。请点「登录 Google」，在弹出的窗口里登录后点「我已登录，继续执行」，任务会自动继续。");
      } else {
        this.pause(error.reason, `${error.message}，已自动暂停执行。${error.reason === "balance" ? "充值后" : "修正 DEEPSEEK_API_KEY 后"}点「恢复执行」。`);
      }
      return;
    }
    if (!control.cancelled && error instanceof ModelServiceError) {
      this.consecutiveModelErrors += 1;
      const threshold = this.modelErrorPauseThreshold();
      if (!hasSubmitIntent) {
        store.updateJob(job.id, { status: "queued", stage: "", reason: null, refundAttempt: true });
        if (this.consecutiveModelErrors >= threshold) {
          this.jobCooldownUntil.delete(job.id);
          store.addEvent(job.id, `模型连续 ${this.consecutiveModelErrors} 次调用失败，任务已放回队列并自动暂停调度：${message}`, "warn");
          this.pause("model", `模型连续 ${this.consecutiveModelErrors} 次调用失败，已自动暂停执行（任务已放回队列未跳过）：${message}。修复模型配置或待服务恢复后点「恢复执行」。`);
        } else {
          const cooldownMs = this.modelErrorCooldownMs();
          if (cooldownMs > 0) this.jobCooldownUntil.set(job.id, Date.now() + cooldownMs);
          store.addEvent(job.id, `模型调用失败（连续第 ${this.consecutiveModelErrors}/${threshold} 次），任务已放回队列，冷却 ${Math.round(cooldownMs / 1000)}s 后自动重试：${message}`, "warn");
        }
      } else {
        store.updateJob(job.id, { status: "uncertain", stage: "待核实", reason: message, nextCheckAt: new Date(Date.now() + 300_000).toISOString() });
        if (this.consecutiveModelErrors >= threshold) {
          store.addEvent(job.id, `模型连续 ${this.consecutiveModelErrors} 次调用失败，提交后待核实，已自动暂停调度：${message}`, "warn");
          this.pause("model", `模型连续 ${this.consecutiveModelErrors} 次调用失败，已自动暂停执行（任务已转待核实）：${message}。修复模型配置或待服务恢复后点「恢复执行」。`);
        }
      }
      return;
    }
    const isEgoClosedOrUnreachable =
      !control.cancelled &&
      /Ego Lite 桥接进程意外退出|closed the connection before the command|启动 Ego Lite 桥接超时|无法启动 .*ego-browser|Ego Lite 桥接未就绪/i.test(message);
    const isEgoBusyOrCreateTimeout =
      !control.cancelled &&
      !hasSubmitIntent &&
      /EGO_POOL_BUSY|EGO_RPC_TIMEOUT\(session\.create\)/i.test(message);
    const isPageOpTimeout =
      !control.cancelled &&
      !hasSubmitIntent &&
      !isEgoBusyOrCreateTimeout &&
      /EGO_RPC_TIMEOUT\(|The operation was aborted due to timeout/i.test(message);

    if (isEgoClosedOrUnreachable) {
      if (!hasSubmitIntent) {
        store.addEvent(job.id, `Ego Lite 已退出或断连，任务放回队列且暂停调度（不再强行拉起 Ego）：${message}`, "warn");
        store.updateJob(job.id, { status: "queued", stage: "", reason: null });
      } else {
        store.addEvent(job.id, `提交后 Ego Lite 断开：${message}`, "warn");
        store.updateJob(job.id, { status: "uncertain", stage: "待核实", reason: message, nextCheckAt: new Date(Date.now() + 300_000).toISOString() });
      }
      this.pauseEgo("closed", "检测到 Ego Lite 已退出或连接断开，调度器已自动暂停（绝不强行拉起 Ego）。准备好后请手动点「恢复执行」。");
      return;
    }
    if (isEgoBusyOrCreateTimeout) {
      const jobRetries = (this.jobTimeoutRequeues.get(job.id) ?? 0) + 1;
      if (jobRetries >= 3) {
        this.jobTimeoutRequeues.delete(job.id);
        this.jobCooldownUntil.delete(job.id);
        const failMsg = `同一任务连续 ${jobRetries} 次建窗超时或繁忙，已停止自动重试`;
        store.addEvent(job.id, `执行失败：${failMsg}`, "error");
        store.updateJob(job.id, { status: "failed", stage: "执行失败", reason: failMsg });
        return;
      }
      const cooldownMs = this.pageTimeoutCooldownMs();
      this.jobTimeoutRequeues.set(job.id, jobRetries);
      if (cooldownMs > 0) this.jobCooldownUntil.set(job.id, Date.now() + cooldownMs);
      this.consecutiveEgoErrors += 1;
      store.addEvent(
        job.id,
        `Ego 并发繁忙或建窗超时（本任务第 ${jobRetries} 次 / 全局连续 ${this.consecutiveEgoErrors} 次），任务放回队列冷却 ${Math.round(cooldownMs / 1000)}s 后重试`,
        "warn",
      );
      store.updateJob(job.id, { status: "queued", stage: "", reason: null });
      if (this.consecutiveEgoErrors >= 3) {
        this.pauseEgo("busy", "Ego Lite 连续 3 次建窗超时或繁忙，调度器已自动暂停以防后台标签堆积。");
      }
      return;
    }
    if (isPageOpTimeout) {
      const jobRetries = (this.jobTimeoutRequeues.get(job.id) ?? 0) + 1;
      if (jobRetries >= 3) {
        this.jobTimeoutRequeues.delete(job.id);
        this.jobCooldownUntil.delete(job.id);
        const failMsg = `同一任务连续 ${jobRetries} 次页面操作超时（可能触发页面渲染异常或无响应），已停止自动重试`;
        store.addEvent(job.id, `执行失败：${failMsg}`, "error");
        store.updateJob(job.id, { status: "failed", stage: "执行失败", reason: failMsg });
        return;
      }
      const cooldownMs = this.pageTimeoutCooldownMs();
      this.jobTimeoutRequeues.set(job.id, jobRetries);
      if (cooldownMs > 0) this.jobCooldownUntil.set(job.id, Date.now() + cooldownMs);
      store.addEvent(
        job.id,
        `单站页面操作超时（本任务第 ${jobRetries}/3 次，冷却 ${Math.round(cooldownMs / 1000)}s 后重试，不暂停全局队列）：${message}`,
        "warn",
      );
      store.updateJob(job.id, { status: "queued", stage: "", reason: null });
      return;
    }
    store.addEvent(job.id, `执行失败：${message}`, "error");
    store.updateJob(job.id, control.cancelled ? { status: "cancelled", stage: "已停止", reason: "用户停止" } : { status: "failed", stage: "执行失败", reason: message });
  }

  /**
   * While nothing is running, open a login-only page now and then. It keeps the session fresh and notices an expired
   * login before a job runs into it, so the queue pauses with a clear message instead of failing job by job.
   */
  private async keepGoogleAlive(startup = false) {
    if (this.googleCheck) return this.googleCheck;
    this.googleCheck = this.probeIdleGoogle(startup).finally(() => { this.googleCheck = null; });
    return this.googleCheck;
  }

  private async probeIdleGoogle(startup: boolean) {
    const browser = browserManager.status();
    const everyMs = Number(process.env.PUBLISH_GOOGLE_CHECK_MINUTES ?? 30) * 60_000;
    const interval = browser.googleSession === "unknown" ? Math.min(60_000, everyMs) : everyMs;
    // 手动暂停的冷启动也只读检查一次，既不恢复队列，也不启动未打开的浏览器。
    const idleStartup = startup && !this.pausedKind && !this.bypassJobIds.size && browser.googleSession === "unknown";
    if (this.active.size || (!this.enabled && !idleStartup) || browser.manualLogin || Date.now() - this.lastGoogleCheck < interval) return;
    // 冷启动只检查已经打开的 Ego。其他平台在桥接就绪后检查。
    if (!browser.launched && browser.googleSession !== "ok") {
      if (browser.driver !== "ego" || process.platform !== "darwin" || process.env.NODE_TEST_CONTEXT ||
          Date.now() < this.nextEgoProcessCheck || !process.getuid) return;
      this.nextEgoProcessCheck = Date.now() + 60_000;
      const open = await new Promise<boolean>(resolve =>
        execFile("/usr/bin/pgrep", ["-u", String(process.getuid!()), "-ix", "ego lite"], { timeout: 1500 }, err => resolve(!err)));
      if (!open || (!this.enabled && !idleStartup) || this.pausedKind || this.shuttingDown || this.active.size || browserManager.status().manualLogin) return;
    }
    if (this.enabled) this.lastGoogleCheck = Date.now();
    const state = await browserManager.checkGoogleSession().catch(() => "unknown" as const);
    if (this.shuttingDown || !this.enabled || browserManager.status().manualLogin) return;
    if (state === "signed_out") this.pause("google", "Google 账号页要求登录。请点「登录 Google」完成登录，再回到工作台确认。");
  }

  private async verifyDue(store: LinkStore) {
    if (this.verifying) return;
    this.verifying = true;
    try {
      resumePublicPageAudits(store);
      const due = store.dueVerifications(18);
      if (!due.length) return;
      // 后台定时复查统一走纯 HTTP（含 Sitemap/站内搜索/Slug 自动发现），不主动开 Ego 浏览器抢占发布资源
      const verifyConcurrency = Math.min(6, due.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < due.length) {
          const job = due[cursor++];
          await verifyJob(store, job, undefined, undefined, null, { httpOnly: true }).catch((error: unknown) =>
            store.addEvent(job.id, `复查失败：${error instanceof Error ? error.message : String(error)}`, "warn"),
          );
        }
      };
      await Promise.all(Array.from({ length: verifyConcurrency }, () => worker()));
    } finally { this.verifying = false; }
  }
}

export const linkRunner = new LinkRunner();
