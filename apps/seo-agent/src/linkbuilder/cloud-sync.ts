import { createHash, createHmac, randomBytes } from "node:crypto";
import type { LinkStore } from "./store.js";
import type { Playbook, Site } from "./types.js";
import type { RecipeStep } from "./replay.js";
import { CommunityData, type CloudEnrichedSitePayload, type CloudMinerReferrerInput } from "./cloud-privacy.js";
export type { CloudEnrichedSitePayload, CloudMinerReferrerInput } from "./cloud-privacy.js";
import { localBinding } from "./device-binding.js";
import { Vault } from "./vault.js";

/**
 * Cloudflare D1 共享外链库 & 经验库双向增量同步客户端：
 * - 本机设置控制所有同步。默认自动登记，只向官方公共库发送安装凭据。优先沿用已有环境配置及个人令牌。
 * - 只同步全员共享数据（站点库、流程笔记/人工指导、可回放配方、标签词典、公共黑名单）；
 *   推广项目、发布任务、站点账密、Token 统计、本地截图严格留在各自本机，绝不上云。
 */

export type CloudTombstone = {
  id: number;
  entityType: "site" | "playbook" | "recipe" | "http_template" | "site_tag" | "tag" | string;
  entityKey: string;
  payload: Record<string, unknown>;
  purgedAt: string;
  reason: string | null;
};

export type CloudPullDelta = {
  role?: "admin" | "contributor" | "ro";
  serverTime: string;
  hasMoreSites: boolean;
  nextSiteOffset: number | null;
  hasMoreSiteTags: boolean;
  nextSiteTagOffset: number | null;
  sites: Array<{
    sourceHost: string;
    entryUrl: string;
    title: string | null;
    linkType: string | null;
    status: string;
    blockCode: string | null;
    blockReason: string | null;
    attributes: Record<string, unknown>;
    exploredAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  siteTags: Array<{
    sourceHost: string;
    dimension: string;
    tagName: string;
    source: "ai" | "manual";
    state: "active" | "removed";
    confidence: number | null;
    createdAt: string;
    updatedAt: string;
  }>;
  playbooks: Array<{
    sourceHost: string;
    version: number;
    aiNotes: string;
    humanGuidance: string;
    author: "ai" | "human" | "migration";
    changeNote: string | null;
    createdAt: string;
  }>;
  recipes: Array<{
    sourceHost: string;
    status: "active" | "disabled" | "stale";
    startUrl: string;
    steps: RecipeStep[];
    successCount: number;
    failureCount: number;
    consecutiveFailures: number;
    lastUsedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  dimensions: Array<{ key: string; label: string; hint: string; sort: number }>;
  tags: Array<{ dimension: string; name: string; name_key: string; source: "ai" | "manual"; confidence: number | null; created_at: string; updated_at: string }>;
  aliases: Array<{ dimension: string; alias_key: string; alias: string; tag_name: string }>;
  blacklist: Array<{ domain: string; created_at: string }>;
  httpTemplates?: Array<{
    source_host: string;
    kind: string;
    status: string;
    page_url: string;
    endpoint_url: string;
    method: string;
    payload_format: string;
    field_map_json: string;
    static_fields_json?: string;
    hidden_field_names_json?: string;
    success_hints_json?: string;
    content_format?: string;
    success_count?: number;
    failure_count?: number;
    consecutive_failures?: number;
    last_used_at?: string | null;
    created_at: string;
    updated_at: string;
  }>;
  tombstones?: CloudTombstone[];
};

export type CloudMinerStats = {
  totalSeeds: number;
  pendingSeeds: number;
  minedSeeds: number;
  skippedSeeds: number;
  projectCompetitorSeeds: number;
  activeLeases: number;
  referrerPairs: number;
  uniqueReferrers: number;
  contributors: number;
  intersectionHosts: number;
  promotedTotal: number;
  serverTime: string;
};

export type CloudMinerSeedInput = {
  domain: string;
  source: "devto" | "showhn" | "manual" | "project_competitor";
  niche?: string | null;
  authorityScore?: number | null;
};

export type CloudMinerExistingSeed = {
  domain: string;
  source: string;
  status: "pending" | "mined" | "skipped";
  authorityScore: number | null;
  lastMinedAt: string | null;
  leasedByOther: boolean;
};

export type CloudMinerClaimedSeed = {
  domain: string;
  url: string;
  source: string;
  niche: string | null;
  authorityScore: number | null;
  leaseExpiresAt: string;
};

export type CloudMinerSkippedSeed = {
  domain: string;
  status: string;
  authorityScore: number | null;
  lastMinedAt: string | null;
  reason: "leased_by_other" | "skipped" | "recently_mined";
};

export type CloudMinerPromotedSite = {
  host: string;
  entryUrl: string;
  title: string | null;
  seedCount: number;
  contributorCount: number;
  authorityScore: number | null;
  linkRel: string | null;
};

const COMMUNITY_ORIGIN = "https://lazydr.com";
const ENABLED_KEY = "cloud_sync_enabled";
const TOKEN_KEY = "cloud_sync_token";
const INSTALLATION_KEY = "cloud_installation_token";
const INSTALLATION_STATUS = "cloud_installation_status";

export class CloudSyncClient {
  private store: LinkStore | null = null;
  private enabled = true;
  private savedToken = "";
  private unreadableToken = false;
  private installationToken = "";
  private installationState: "new" | "active" | "revoked" | "unreadable" = "new";
  private role: CloudPullDelta["role"];
  private session = new AbortController();
  private pulling = false;
  private merging = false;
  private lastPullAt: string | null = null;
  private lastPushAt: string | null = null;
  private lastError: string | null = null;
  private pushCount = 0;
  private lastPullSummary: { sites: number; playbooks: number; recipes: number; siteTags: number } | null = null;
  private cachedMinerStats: { data: CloudMinerStats; fetchedAt: number } | null = null;
  private boundDeviceId: string | null = null;

  private bindingError: string | null = null;
  private readonly localFallback = randomBytes(16).toString("hex");
  private changedDevice = false;
  constructor(private readonly vault = new Vault(), private readonly binding = localBinding) {}

  /** 在任何启动迁移和后台任务之前读取本机偏好，不能依赖已打开的 Web 页面。 */
  bind(store: LinkStore) {
    this.resetConnection();
    this.store = store;
    const saved = store.getMeta(ENABLED_KEY);
    this.enabled = saved == null ? !/^(0|false|off)$/i.test(process.env.SEO_CLOUD_ENABLED?.trim() ?? "") : saved === "1";
    this.savedToken = "";
    this.unreadableToken = false;
    const encrypted = store.getMeta(TOKEN_KEY);
    if (encrypted) {
      try { this.savedToken = this.vault.decrypt(encrypted); }
      catch { this.unreadableToken = true; }
    }
    this.installationToken = "";
    const installation = store.getMeta(INSTALLATION_KEY);
    const state = store.getMeta(INSTALLATION_STATUS);
    this.installationState = state === "revoked" ? "revoked" : "new";
    if (installation && state !== "revoked") {
      try {
        const token = this.vault.decrypt(installation);
        if (!/^hubn_[\w-]{43}$/.test(token)) throw new Error("安装凭据无效");
        this.installationToken = token;
        if (state === "active") this.installationState = "active";
      } catch { this.installationState = "unreadable"; }
    }
    this.bindDevice(store);
  }

  private bindDevice(store: LinkStore) {
    this.boundDeviceId = null;
    this.bindingError = null;
    this.changedDevice = false;
    const previous = store.getMeta("cloud_device_binding");
    const existing = store.getMeta("cloud_node_id");
    const fixed = process.env.SEO_CLOUD_DEVICE_ID?.trim();
    const fixedHash = fixed && /^[a-zA-Z0-9._:@-]{3,80}$/.test(fixed) ? createHash("sha256").update(fixed).digest("hex") : "";
    const oldOverride = store.getMeta("cloud_device_override");
    try {
      const local = this.binding();
      const valid = Boolean(existing && /^[a-zA-Z0-9._:@-]{6,80}$/.test(existing));
      // 旧库没有归属标记，无法区分原件与副本。仅对可换发的随机身份做一次本机绑定。
      const changed = !valid || previous !== local;
      let conflict = store.getMeta("cloud_device_conflict");
      if (changed && (this.installationState === "revoked" || this.installationState === "unreadable")) {
        // 禁止借迁移绕过撤销，或在密钥缺失时覆盖库内密文。
        this.boundDeviceId = existing;
        this.bindingError = "原安装已撤销或凭据不可读。请核对原备份和本机密钥。";
        return;
      }
      if (changed) {
        const next = `node_${randomBytes(8).toString("hex")}`;
        this.changedDevice = Boolean(existing || this.installationToken);
        // 复制库里的管理端固定 ID 不能沿用到另一台机器。只记摘要，保留管理端配置本身。
        if (this.changedDevice) conflict = oldOverride || (previous ? null : fixedHash);
        store.bindCommunityDevice(next, local, this.changedDevice, conflict);
        this.installationToken = "";
        this.installationState = "new";
        this.boundDeviceId = next;
      } else {
        this.boundDeviceId = existing;
      }
      if (!this.automatic && fixedHash && oldOverride !== fixedHash) {
        store.setMeta("cloud_device_override", fixedHash, true);
      }
      if (!this.automatic && fixedHash && conflict === fixedHash) {
        this.bindingError = "迁移后请为本机设置独立的 SEO_CLOUD_DEVICE_ID，或取消固定值。";
      }
    } catch {
      // 标记不可写或损坏时保持本地可用，但绝不沿用一个未经确认的远程身份。
      this.bindingError = "无法确认本机设备标记，请检查本机状态目录的权限。";
    }
    if (this.bindingError) this.lastError = this.bindingError;
  }

  private resetConnection() {
    this.session.abort();
    this.session = new AbortController();
    this.pulling = false;
    this.role = undefined;
    this.cachedMinerStats = null;
    this.lastError = null;
    this.lastPullAt = this.lastPushAt = null;
    this.lastPullSummary = null;
    this.pushCount = 0;
  }

  setEnabled(store: LinkStore, enabled: boolean) {
    if (store !== this.store) throw new Error("外链库尚未初始化");
    if (enabled !== this.enabled) {
      store.setMeta(ENABLED_KEY, enabled ? "1" : "0", true);
      this.enabled = enabled;
      this.resetConnection();
      if (this.canPull) void this.pull(store).catch(() => undefined);
    }
    return this.status();
  }

  /** 只将界面输入的社区令牌发往签发它的官方地址，绝不转发到自定义中心。 */
  async setCommunityToken(store: LinkStore, token: string | null) {
    if (store !== this.store) throw new Error("外链库尚未初始化");
    if (token === null && !this.savedToken && !this.unreadableToken) return this.status();
    if (token !== null) {
      if (this.bindingError) throw new Error(this.bindingError);
      if (!this.enabled) throw new Error("请先开启公共外链库");
      if (this.environmentConfigured) throw new Error("当前由环境变量管理连接");
      if (!/^hubc_[\w-]{38}$/.test(token)) throw new Error("请填写完整的 LazyDR 社区协作令牌");
      const session = this.session.signal;
      const res = await fetch(COMMUNITY_ORIGIN + "/v1/sync/access", {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.any([session, AbortSignal.timeout(10_000)]),
      }).catch(() => null);
      const access = await res?.json().catch(() => null) as { role?: string } | null;
      if (session.aborted) throw new Error("连接设置已变更，请重试");
      if (res?.status === 401 || access?.role === "ro") throw new Error("需要有效的读写协作令牌，请在云端设置中领取");
      if (!res?.ok || access?.role !== "contributor") throw new Error("暂时无法验证社区令牌，本地外链库仍可使用");
    }
    store.setMeta(TOKEN_KEY, token ? this.vault.encrypt(token) : "", true);
    this.savedToken = token ?? "";
    this.unreadableToken = false;
    this.resetConnection();
    if (this.canPull) void this.pull(store).catch(() => undefined);
    return this.status();
  }

  /** 获取已核对本机归属的持久化设备标识（所有上云写入都会通过 X-Client-Device 携带，供云端归属审计与单设备一键清理）。 */
  getNodeId(store: LinkStore): string {
    if (this.store !== store || !this.boundDeviceId || this.bindingError) throw new Error("本机公共库身份未就绪");
    return this.boundDeviceId;
  }

  get deviceId(): string | null {
    if (this.bindingError) return null;
    if (this.automatic) return this.boundDeviceId;
    const fromEnv = (process.env.SEO_CLOUD_DEVICE_ID ?? "").trim();
    if (fromEnv && /^[a-zA-Z0-9._:@-]{3,80}$/.test(fromEnv)) return fromEnv;
    return this.boundDeviceId;
  }

  /** 为项目外链监控反哺生成不可逆脱敏键（mon:<hex>），防止从云端反推用户项目域名。 */
  anonymizeMonitorTarget(store: LinkStore, targetHost: string): string {
    // 此键也用于纯本地挖掘。公共库不可用时不阻断本地流程，远端请求仍严格受 configured 约束。
    const nodeId = store.getMeta("cloud_node_id") || this.localFallback;
    const clean = targetHost.trim().toLowerCase().replace(/^www\./, "");
    const digest = createHash("sha256").update(`${nodeId}:${clean}`).digest("hex").slice(0, 20);
    return `mon:${digest}`;
  }

  private get environmentConfigured(): boolean {
    return Boolean(process.env.SEO_CLOUD_URL?.trim() && process.env.SEO_CLOUD_TOKEN?.trim());
  }

  get baseUrl(): string {
    return this.environmentConfigured ? process.env.SEO_CLOUD_URL!.trim().replace(/\/+$/, "") : COMMUNITY_ORIGIN;
  }

  private get automatic(): boolean {
    return !this.environmentConfigured && !this.savedToken && !this.unreadableToken;
  }

  // 仅填了自定义中心或密钥之一时不擅自切换目的地，更不能把预设密钥发到别处。
  private get incompleteEnvironment(): boolean {
    const origin = process.env.SEO_CLOUD_URL?.trim().replace(/\/+$/, "");
    return this.automatic && Boolean(process.env.SEO_CLOUD_TOKEN?.trim() || (origin && origin !== COMMUNITY_ORIGIN));
  }

  private get token(): string {
    if (this.environmentConfigured) return process.env.SEO_CLOUD_TOKEN!.trim();
    return this.automatic ? this.installationToken : this.savedToken;
  }

  /** 首次启动尚无凭据也可拉取。所有贡献仍以登记成功为前提。 */
  get canPull(): boolean {
    if (!this.store || !this.enabled || this.bindingError || this.incompleteEnvironment) return false;
    return this.automatic
      ? this.installationState === "new" || this.installationState === "active"
      : Boolean(this.token);
  }

  get configured(): boolean {
    return this.canPull && (!this.automatic || this.installationState === "active");
  }

  /** 新版个人令牌不能管理全局数据。不要把这类本地操作发到必定会拒绝它们的接口。 */
  private get restricted(): boolean {
    return !this.environmentConfigured || (this.role ? this.role !== "admin" : /^hubc_[\w-]{38}$/.test(this.token));
  }

  status() {
    return {
      enabled: this.enabled,
      credentialSource: this.environmentConfigured || this.incompleteEnvironment ? "environment" : this.automatic ? "automatic" : "local",
      deviceChanged: this.changedDevice,
      deviceError: this.bindingError,
      credentialError: Boolean(this.bindingError) || this.incompleteEnvironment || (!this.environmentConfigured && this.unreadableToken) ||
        (this.automatic && this.installationState === "unreadable"),
      revoked: this.automatic && this.installationState === "revoked",
      readOnly: this.role === "ro",
      configured: this.configured,
      url: this.configured ? this.baseUrl.split(/[?#]/)[0].replace(/\/\/[^/]*@/, "//") : null,
      deviceId: this.deviceId,
      pulling: this.pulling,
      lastPullAt: this.lastPullAt,
      lastPushAt: this.lastPushAt,
      pushCount: this.pushCount,
      lastPullSummary: this.lastPullSummary,
      lastError: this.bindingError ?? this.lastError,
    };
  }

  private setInstallationState(store: LinkStore, state: "active" | "new" | "revoked") {
    this.installationState = state;
    store.setMeta(INSTALLATION_STATUS, state, true);
  }

  /** 先在本机加密落盘，再登记同一随机令牌。即使响应丢失也不会重复领取新身份。 */
  private async registerInstallation(store: LinkStore, session: AbortSignal) {
    if (!this.installationToken) {
      const token = "hubn_" + randomBytes(32).toString("base64url");
      store.setMeta(INSTALLATION_KEY, this.vault.encrypt(token), true);
      this.installationToken = token;
    }
    const res = await fetch(COMMUNITY_ORIGIN + "/v1/sync/register", {
      method: "POST",
      headers: { Authorization: "Bearer " + this.installationToken, "X-Client-Device": this.getNodeId(store) },
      redirect: "error",
      signal: AbortSignal.any([session, AbortSignal.timeout(10_000)]),
    });
    const result = await res.json().catch(() => null) as { role?: string; code?: string } | null;
    session.throwIfAborted();
    if (res.status === 403 && result?.code === "installation_revoked") this.setInstallationState(store, "revoked");
    if (!res.ok || result?.role !== "contributor") throw new Error("暂时无法登记公共外链库，本地任务继续运行");
    this.setInstallationState(store, "active");
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    if (!this.configured) throw new Error("公共外链库未连接");
    if (this.role === "ro" && method !== "GET") throw new Error("请改用读写协作令牌");
    const session = this.session.signal;
    const devId = this.deviceId;
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(devId ? { "X-Client-Device": devId } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([session, AbortSignal.timeout(timeoutMs)]),
    });
    const text = await response.text();
    session.throwIfAborted();
    // 错误页和代理响应可能回显请求头或请求体，不能直接进入健康接口或日志。
    if (!response.ok) {
      if (this.automatic && this.store && this.installationState === "active") {
        if (response.status === 401) this.setInstallationState(this.store, "new");
        if (response.status === 403) {
          let code: unknown;
          try { code = JSON.parse(text)?.code; } catch { /* 代理错误页 */ }
          if (code === "installation_revoked") this.setInstallationState(this.store, "revoked");
        }
      }
      throw new Error(`公共库请求失败 (HTTP ${response.status})`);
    }
    try { return (text ? JSON.parse(text) : {}) as T; }
    catch { throw new Error("公共库返回的数据格式无效"); }
  }

  private publicData(host?: string) {
    if (!this.store) throw new Error("公共外链库尚未初始化");
    const context = host && this.store.siteRedactionInputs(host);
    const projects = this.store.listProjects();
    return context ? new CommunityData(projects.concat(context.projects), context.submittedValues) : new CommunityData(projects);
  }

  /** 导出、过滤都在本地事务之外，失败时不打断本地作业，未实际发出请求不计入贡献数。 */
  private fire(label: string, host: string, fn: (data: CommunityData) => Promise<unknown> | null) {
    if (!this.configured || this.merging || this.role === "ro") return;
    const session = this.session.signal;
    void (async () => {
      try {
        const data = this.publicData(host);
        if (!data.publicHost(host)) return;
        const pending = fn(data);
        if (!pending) return;
        await pending;
        if (session.aborted) return;
        this.pushCount++;
        this.lastPushAt = new Date().toISOString();
        this.lastError = null;
      } catch (error) {
        if (session.aborted) return;
        this.lastError = `${label}: ${error instanceof Error ? error.message : String(error)}`;
      }
    })();
  }

  pushSite(site: Site) {
    this.fire("站点", site.sourceHost, (data) => {
      const clean = data.site(site);
      if (!clean) return null;
      const { sourceHost, entryUrl, ...fields } = clean;
      const session = this.session.signal;
      return this.request("POST", "/v1/sites", { url: entryUrl, ...fields }).then(() => {
        session.throwIfAborted();
        return this.request("PATCH", `/v1/sites/${encodeURIComponent(sourceHost)}`, { entryUrl, ...fields });
      });
    });
  }

  pushPlaybook(playbook: Playbook) {
    this.fire("站点笔记", playbook.sourceHost, ({ notes }) => {
      const aiNotes = notes.playbook(playbook.aiNotes);
      const humanGuidance = this.restricted ? "" : notes.playbook(playbook.humanGuidance);
      if (!aiNotes && !humanGuidance) return null;
      return this.request("PUT", `/v1/sites/${encodeURIComponent(playbook.sourceHost)}/playbook`, {
        aiNotes: aiNotes || undefined, humanGuidance: humanGuidance || undefined, author: playbook.author,
        changeNote: "更新站点操作经验",
      });
    });
  }

  pushRecipeSave(host: string, startUrl: string, steps: RecipeStep[]) {
    this.fire("回放流程", host, (data) => {
      const recipe = data.recipe(host, startUrl, steps);
      return recipe && this.request("POST", `/v1/sites/${encodeURIComponent(host)}/recipe`, recipe);
    });
  }

  pushRecipeOutcome(host: string, success: boolean) {
    this.fire("回放结果", host, () =>
      this.request("POST", `/v1/sites/${encodeURIComponent(host)}/recipe`, { action: "record", success }),
    );
  }

  pushRecipeStatus(host: string, status: "active" | "disabled") {
    if (this.restricted) return;
    this.fire("回放状态", host, () =>
      this.request("POST", `/v1/sites/${encodeURIComponent(host)}/recipe`, { action: "status", status }),
    );
  }

  pushSiteTag(host: string, dimension: string, name: string, source: "ai" | "manual" = "manual", confidence: number | null = null) {
    this.fire("站点标签", host, (data) => data.tag(dimension, name)
      ? this.request("POST", `/v1/sites/${encodeURIComponent(host)}/tags`, { dimension, name, source, confidence })
      : null);
  }

  deleteSiteTag(host: string, dimension: string, name: string) {
    if (this.restricted) return;
    this.fire("移除标签", host, (data) => {
      if (!data.tag(dimension, name)) return null;
      const qs = new URLSearchParams({ dimension, name });
      return this.request("DELETE", `/v1/sites/${encodeURIComponent(host)}/tags?${qs.toString()}`);
    });
  }

  pushBlacklist(domain: string) {
    if (this.restricted) return;
    this.fire("公共黑名单", domain, () => this.request("POST", "/v1/blacklist", { domain }));
  }

  deleteBlacklist(domain: string) {
    if (this.restricted) return;
    this.fire("移除黑名单", domain, () => this.request("DELETE", `/v1/blacklist/${encodeURIComponent(domain)}`));
  }

  /** 从 Cloudflare Hub 增量拉取（首次则分页全量拉取）并合并进本地镜像库，绝不覆盖本地私有数据。 */
  async pull(store: LinkStore, options: { full?: boolean } = {}) {
    if (store !== this.store || !this.canPull) return { skipped: true, reason: this.enabled ? "公共外链库暂不可用" : "公共外链库已关闭" };
    if (this.pulling) return { skipped: true, reason: "同步正在进行中" };
    const session = this.session.signal;
    this.pulling = true;
    const summary = { sites: 0, playbooks: 0, recipes: 0, siteTags: 0 };
    try {
      if (this.automatic && this.installationState === "new") {
        await this.registerInstallation(store, session);
        session.throwIfAborted();
      }
      const since = options.full ? "" : (store.getMeta("cloud_sync_since") ?? "");
      let siteOffset: number | null = 0;
      let siteTagOffset: number | null = 0;
      let serverTime = "";

      while (siteOffset !== null || siteTagOffset !== null) {
        const qs = new URLSearchParams();
        if (since) qs.set("since", since);
        qs.set("limit", "500");
        qs.set("siteOffset", String(siteOffset === null ? -1 : siteOffset));
        qs.set("siteTagOffset", String(siteTagOffset === null ? -1 : siteTagOffset));
        const delta = await this.request<CloudPullDelta>("GET", `/v1/sync/pull?${qs.toString()}`, undefined, 30_000);
        session.throwIfAborted();
        this.role = delta.role;
        if (!serverTime) serverTime = delta.serverTime;

        this.merging = true;
        try {
          store.mergeCloudSnapshot(delta);
        } finally {
          this.merging = false;
        }
        summary.sites += delta.sites.length;
        summary.playbooks += delta.playbooks.length;
        summary.recipes += delta.recipes.length;
        summary.siteTags += delta.siteTags.length;

        siteOffset = delta.hasMoreSites ? delta.nextSiteOffset : null;
        siteTagOffset = delta.hasMoreSiteTags ? delta.nextSiteTagOffset : null;
      }

      if (serverTime) store.setMeta("cloud_sync_since", serverTime);
      this.lastPullAt = new Date().toISOString();
      this.lastPullSummary = summary;
      this.lastError = null;
      return { ok: true, since: since || null, serverTime, ...summary };
    } catch (error) {
      if (session.aborted) return { skipped: true, reason: "公共外链库连接已变更" };
      this.lastError = `pull: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    } finally {
      if (!session.aborted) this.pulling = false;
    }
  }

  /** 将当前本机全量共享数据（外链库、标签、黑名单、流程笔记、回放配方、HTTP 模板）分批导入远程共享库（LazyDR D1）。 */
  async pushAll(store: LinkStore) {
    if (!this.configured) throw new Error(this.enabled ? "公共外链库尚未连接" : "公共外链库已关闭");
    if (this.restricted) throw new Error("仅公共库管理员可以导入全量数据");
    const snap = this.publicData().snapshot(store.exportSharedSnapshot());
    const totals = {
      dimensions: 0,
      tags: 0,
      aliases: 0,
      blacklist: 0,
      sites: 0,
      siteTags: 0,
      playbooks: 0,
      recipes: 0,
      httpTemplates: 0,
    };

    // 1. 先同步基础词典与黑名单
    const metaRes = await this.request<{ imported: typeof totals }>("POST", "/v1/admin/import", {
      dimensions: snap.dimensions,
      tags: snap.tags,
      aliases: snap.aliases,
      blacklist: snap.blacklist,
    }, 60_000);
    totals.dimensions += metaRes.imported.dimensions;
    totals.tags += metaRes.imported.tags;
    totals.aliases += metaRes.imported.aliases;
    totals.blacklist += metaRes.imported.blacklist;

    // 2. 分批上传站点（每批 400 个，确保远低于 D1 单次 batch 上限与 Worker CPU 限制）
    for (let i = 0; i < snap.sites.length; i += 400) {
      const r = await this.request<{ imported: typeof totals }>("POST", "/v1/admin/import", { sites: snap.sites.slice(i, i + 400) }, 60_000);
      totals.sites += r.imported.sites;
    }

    // 3. 分批上传站点标签关联（每批 800 条）
    for (let i = 0; i < snap.siteTags.length; i += 800) {
      const r = await this.request<{ imported: typeof totals }>("POST", "/v1/admin/import", { siteTags: snap.siteTags.slice(i, i + 800) }, 60_000);
      totals.siteTags += r.imported.siteTags;
    }

    // 4. 分批上传经验库：流程笔记与人工指导（每批 200 条）
    for (let i = 0; i < snap.playbooks.length; i += 200) {
      const r = await this.request<{ imported: typeof totals }>("POST", "/v1/admin/import", { playbooks: snap.playbooks.slice(i, i + 200) }, 60_000);
      totals.playbooks += r.imported.playbooks;
    }

    // 5. 分批上传经验库：成功回放配方（每批 100 条）
    for (let i = 0; i < snap.recipes.length; i += 100) {
      const r = await this.request<{ imported: typeof totals }>("POST", "/v1/admin/import", { recipes: snap.recipes.slice(i, i + 100) }, 60_000);
      totals.recipes += r.imported.recipes;
    }

    // 6. 分批上传 HTTP 直连提交模板（每批 100 条）
    for (let i = 0; i < snap.httpTemplates.length; i += 100) {
      const r = await this.request<{ imported: Partial<typeof totals> }>("POST", "/v1/admin/import", { httpTemplates: snap.httpTemplates.slice(i, i + 100) }, 60_000);
      totals.httpTemplates += Number(r.imported.httpTemplates ?? 0);
    }

    this.lastPushAt = new Date().toISOString();
    this.lastError = null;
    return { ok: true, totals };
  }

  // ---------- 分布式挖链协同：种子共享、租约领锁、跨用户全局交集 ----------

  getCachedMinerStats(): CloudMinerStats | null {
    return this.configured ? this.cachedMinerStats?.data ?? null : null;
  }

  async fetchMinerStats(force = false): Promise<CloudMinerStats | null> {
    if (!this.configured) return null;
    if (!force && this.cachedMinerStats && Date.now() - this.cachedMinerStats.fetchedAt < 30_000) {
      return this.cachedMinerStats.data;
    }
    try {
      const data = await this.request<CloudMinerStats>("GET", "/v1/miner/stats", undefined, 10_000);
      this.cachedMinerStats = { data, fetchedAt: Date.now() };
      return data;
    } catch {
      return this.cachedMinerStats?.data ?? null;
    }
  }

  /** 向云端共享池脱敏提交公共同行种子，并带回云端已有的预筛 Rank / 已查状态，避免重复预筛与撞车。 */
  async submitMineSeeds(
    store: LinkStore,
    seeds: CloudMinerSeedInput[],
  ): Promise<{ added: number; total: number; existing: CloudMinerExistingSeed[] } | null> {
    if (!this.configured || !seeds.length) return null;
    try {
      const nodeId = this.getNodeId(store);
      const data = this.publicData();
      seeds = seeds.filter((s) => data.publicHost(s.domain))
        .map(({ domain, source, authorityScore }) => ({ domain, source, authorityScore }));
      if (!seeds.length) return null;
      let added = 0;
      let total = 0;
      const existing: CloudMinerExistingSeed[] = [];
      for (let i = 0; i < seeds.length; i += 250) {
        const res = await this.request<{ added: number; total: number; existing: CloudMinerExistingSeed[] }>(
          "POST",
          "/v1/miner/seeds",
          { nodeId, seeds: seeds.slice(i, i + 250) },
          20_000,
        );
        added += Number(res.added ?? 0);
        total = Number(res.total ?? total);
        if (Array.isArray(res.existing)) existing.push(...res.existing);
      }
      this.cachedMinerStats = null;
      return { added, total, existing };
    } catch {
      return null;
    }
  }

  /** 将本地大包预筛出的种子体量（Rank）回报云端共享，全社区后续无需再花钱重查。 */
  async reportSeedScreenings(
    updates: Array<{ domain: string; authorityScore: number | null; status?: "pending" | "skipped" }>,
  ): Promise<boolean> {
    if (!this.configured || !updates.length) return false;
    try {
      const data = this.publicData();
      updates = updates.filter((s) => data.publicHost(s.domain))
        .map(({ domain, authorityScore, status }) => ({ domain, authorityScore, status }));
      if (!updates.length) return false;
      for (let i = 0; i < updates.length; i += 400) {
        await this.request("POST", "/v1/miner/seeds/screen", { updates: updates.slice(i, i + 400) }, 20_000);
      }
      this.cachedMinerStats = null;
      return true;
    } catch {
      return false;
    }
  }

  /** 向云端申请原子租约锁领取待反查种子；preferDomains 中已被别人查过或锁定的会立刻返回跳过列表。 */
  async claimMineSeeds(
    store: LinkStore,
    options: {
      limit?: number;
      staleDays?: number;
      leaseMinutes?: number;
      preferDomains?: string[];
      seedMinAs?: number;
      seedMaxAs?: number;
    } = {},
  ): Promise<{ claimed: CloudMinerClaimedSeed[]; skippedHandled: CloudMinerSkippedSeed[] } | null> {
    if (!this.configured) return null;
    try {
      const nodeId = this.getNodeId(store);
      const data = this.publicData();
      const preferDomains = options.preferDomains?.filter((host) => data.publicHost(host)) ?? [];
      if (options.preferDomains?.length && !preferDomains.length) return null;
      return await this.request<{ claimed: CloudMinerClaimedSeed[]; skippedHandled: CloudMinerSkippedSeed[] }>(
        "POST",
        "/v1/miner/seeds/claim",
        {
          nodeId,
          limit: options.limit ?? 1,
          staleDays: options.staleDays ?? 60,
          leaseMinutes: options.leaseMinutes ?? 30,
          preferDomains,
          seedMinAs: options.seedMinAs ?? 10,
          seedMaxAs: options.seedMaxAs ?? 35,
        },
        15_000,
      );
    } catch {
      return null;
    }
  }

  /** 停止挖掘或异常中断时主动释放本节点持有的种子租约。 */
  async releaseMineSeeds(store: LinkStore, domains?: string[]): Promise<boolean> {
    if (!this.configured) return false;
    try {
      const nodeId = this.getNodeId(store);
      const data = this.publicData();
      if (domains?.length) {
        domains = domains.filter((host) => data.publicHost(host));
        if (!domains.length) return false;
      }
      await this.request("POST", "/v1/miner/seeds/release", { nodeId, ...(domains?.length ? { domains } : {}) }, 10_000);
      return true;
    } catch {
      return false;
    }
  }

  /** 上报单种子反查出的公共外链源，在云端做跨用户全局交集聚合；传 deferPromotion=true 时只返回待加工候选列表，由挖掘方打完标签再打包传成品。 */
  async reportMineResult(
    store: LinkStore,
    input: {
      seedDomain: string;
      source?: "devto" | "showhn" | "manual" | "project_competitor";
      status: "mined" | "skipped";
      referrers: CloudMinerReferrerInput[];
      minSeedCount: number;
      minAuthorityScore: number;
      minContributors?: number;
      deferPromotion?: boolean;
    },
  ): Promise<{ recorded: number; skippedExisting: number; promoted: CloudMinerPromotedSite[]; readyToEnrich?: CloudMinerPromotedSite[] } | null> {
    if (!this.configured) return null;
    try {
      const nodeId = this.getNodeId(store);
      const data = this.publicData();
      if (!data.publicHost(input.seedDomain)) return null;
      const res = await this.request<{
        recorded: number;
        skippedExisting: number;
        promoted: CloudMinerPromotedSite[];
        readyToEnrich?: CloudMinerPromotedSite[];
      }>(
        "POST",
        "/v1/miner/report",
        {
          nodeId, seedDomain: input.seedDomain, source: input.source, status: input.status,
          referrers: data.referrers(input.referrers), minSeedCount: input.minSeedCount,
          minAuthorityScore: input.minAuthorityScore, minContributors: input.minContributors,
          deferPromotion: input.deferPromotion,
        },
        25_000,
      );
      this.cachedMinerStats = null;
      return res;
    } catch {
      return null;
    }
  }

  /** 将项目外链监控顺带发现的公共来源站脱敏反哺到云端全局交集池（仅传单向哈希键，绝不传项目域名）。 */
  async reportMonitorFeedback(
    store: LinkStore,
    input: {
      targetHost: string;
      referrers: CloudMinerReferrerInput[];
      minSeedCount?: number;
      minAuthorityScore?: number;
      deferPromotion?: boolean;
    },
  ): Promise<{ recorded: number; skippedExisting: number; promoted: CloudMinerPromotedSite[]; readyToEnrich?: CloudMinerPromotedSite[] } | null> {
    if (!this.configured || !input.referrers.length) return null;
    try {
      const nodeId = this.getNodeId(store);
      const referrers = this.publicData().referrers(input.referrers, true).slice(0, 300);
      if (!referrers.length) return null;
      // 节点编号也随请求发送，不可用作远程关联键的秘密。保留本机旧键，另用仅本机持有的随机密钥生成公共键。
      let key = store.getMeta("cloud_monitor_key");
      if (!key) {
        key = randomBytes(32).toString("hex");
        store.setMeta("cloud_monitor_key", key, true);
      }
      const digest = createHmac("sha256", key).update(this.anonymizeMonitorTarget(store, input.targetHost)).digest("hex");
      const anonymousSeedKey = "mon:" + digest.slice(0, 20);
      const res = await this.request<{
        recorded: number;
        skippedExisting: number;
        promoted: CloudMinerPromotedSite[];
        readyToEnrich?: CloudMinerPromotedSite[];
      }>(
        "POST",
        "/v1/miner/monitor-feedback",
        {
          nodeId,
          anonymousSeedKey,
          referrers,
          minSeedCount: input.minSeedCount ?? 2,
          minAuthorityScore: input.minAuthorityScore ?? 10,
          deferPromotion: input.deferPromotion ?? false,
        },
        20_000,
      );
      this.cachedMinerStats = null;
      return res;
    } catch {
      return null;
    }
  }

  /** 将挖掘方本地已完成预筛 + AI 打标签的成品站点（含属性、全套标签与 L1 HTTP 模板）一次性原子上传至 LazyDR 共享库。 */
  async publishEnrichedSites(
    sites: CloudEnrichedSitePayload[],
  ): Promise<{ ok: boolean; published: number; skipped: number; hosts: string[] } | null> {
    if (!this.configured || !sites.length) return null;
    const session = this.session.signal;
    let published = 0;
    let skipped = 0;
    const hosts: string[] = [];
    try {
      const safeSites = this.publicData().enriched(sites);
      skipped += sites.length - safeSites.length;
      for (let i = 0; i < safeSites.length; i += 50) {
        const res = await this.request<{ ok: boolean; published: number; skipped: number; hosts: string[] }>(
          "POST",
          "/v1/sites/publish-enriched",
          { sites: safeSites.slice(i, i + 50) },
          30_000,
        );
        published += Number(res.published ?? 0);
        skipped += Number(res.skipped ?? 0);
        if (Array.isArray(res.hosts)) hosts.push(...res.hosts);
      }
      this.pushCount += published;
      this.lastPushAt = new Date().toISOString();
      this.lastError = null;
      this.cachedMinerStats = null;
      return { ok: true, published, skipped, hosts };
    } catch (error) {
      if (session.aborted) return null;
      this.lastError = `publishEnrichedSites: ${error instanceof Error ? error.message : String(error)}`;
      return null;
    }
  }
}

export const cloudSync = new CloudSyncClient();
