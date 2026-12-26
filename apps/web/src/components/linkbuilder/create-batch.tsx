"use client";

import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, LoaderCircle, SlidersHorizontal, Target, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { isCloudSaasMode, query, saasFetch, send, type Batch, type Meta, type Page, type Project, type ProjectWithCounts, type PublishMixConfig, type Site, type SiteFilterPayload } from "./api";
import { ErrorNotice, MultiFilter, useResource } from "./common";
import { PublishMixEditor, formatMixSummary, normalizePublishMixClient } from "./publish-mix";

type Created = {
  batch: Batch;
  batchId?: string;
  projectId?: string;
  created: number;
  skipped: Record<string, number> | number;
  runningWhilePaused?: boolean;
  targetOnline?: boolean;
  startedCount?: number;
  runnerEnabled?: boolean;
  pausedKind?: string | null;
  pausedReason?: string | null;
  limitReason?: "batch" | "queue" | null;
};
type BatchQuota = {
  maxBatchSize: number;
  maxManualHosts: number | null;
  maxQueuedJobs: number | null;
  queued: number;
  remaining: number | null;
  runnerEnabled: boolean;
  pausedKind: string | null;
  pausedReason: string | null;
};

function parseTarget(raw: string) {
  try {
    const url = new URL(raw);
    return /^https?:\/\//i.test(raw) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function cloudBatchMessage(result: Created, requested: number, hostname?: string) {
  const detail = result.limitReason === "queue" ? "（受队列剩余额度限制）"
    : result.limitReason === "batch" ? "（受单批上限限制）"
    : result.created < requested && !result.skipped ? "（可选站点已变化）" : "";
  if (!result.created) return detail + "，没有新增任务。";
  const pieces = [detail + `，${hostname ? "指定电脑 " + hostname : "自动分配电脑"}。`];
  if (result.startedCount) pieces.push(`本批已启动 ${result.startedCount} 个。`);
  if (result.runnerEnabled === false) pieces.push("全局已暂停，排队任务需恢复全部项目后才可执行。");
  if (result.pausedKind && result.pausedKind !== "bridge_offline") {
    pieces.push(result.pausedReason || "执行器已暂停，请先处理顶部提示。");
  }
  if (result.targetOnline === false) pieces.push(hostname ? "指定电脑离线，等待该设备连接。" : "没有在线电脑，请先接入 Ego。");
  if (pieces.length === 1) pieces.push("已加入队列，等待调度。");
  return pieces.join("");
}
const skippedText = (skipped: Record<string, number> | number | undefined) => {
  if (typeof skipped === "number") return skipped > 0 ? `重复 ${skipped}` : "";
  if (!skipped) return "";
  return Object.entries(skipped).map(([reason, count]) => `${reason} ${count}`).join("，");
};

type ExecutionClientOption = {
  clientId: string;
  hostname: string;
  platform: string;
  online: boolean;
  activeJobs: number;
};

/** Where to publish when the user did not pick sites by hand. */
const SOURCES = [
  { value: "workable", label: "已探索可发送的站点", hint: "成功率最高，优先使用已有回放流程" },
  { value: "unexplored", label: "还没探索过的站点", hint: "AI 边摸索边发送，并自动记录流程" },
  { value: "blocked", label: "曾经无法发送的站点", hint: "仅在补充了人工指导或站点有变化时值得重试" },
] as const;

const QUICK_LIMITS = ["10", "25", "50"] as const;

function UnattendedOption({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const hintId = useId();
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-muted/30 px-3 py-2 text-sm has-checked:border-primary has-checked:bg-primary/5">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)}
        aria-label="无人值守" aria-describedby={hintId} />
      <span>
        <span className="flex items-center gap-1 font-medium">
          <Zap className="size-3.5 text-primary" />
          无人值守
        </span>
        <span id={hintId} aria-live="polite" className="block text-xs leading-relaxed text-muted-foreground">
          {checked
            ? "先自动处理。仍需人工时跳过该站，不保留页面。"
            : "先自动处理。仍需人工时，可在「待处理」接管已保留的页面。保留名额有限。"}
        </span>
      </span>
    </label>
  );
}

type PublishDialogProps = {
  project: Project;
  hosts?: string[];
  /** 来自外链库「按当前筛选批量发布」的筛选条件，跨页直接由后端智能排序选取 */
  presetFilter?: SiteFilterPayload;
  presetSummary?: string;
  /** 仅筛选此前验证遇阻的站点。是否无人值守由本次选择决定。 */
  manualMode?: boolean;
  meta: Meta | null;
  runnerPaused?: boolean;
  onClose: () => void;
  onCreated: (message: string, projectId: string, batchId?: string) => void;
};

type GoalDraft = { targetUrl: string; anchors: string; note: string };
const emptyGoal = { targetUrl: "", anchors: "", note: "" };

export function PublishDialog(props: PublishDialogProps) {
  const initialProject = props.project;
  const projectList = useResource<ProjectWithCounts[]>("projects");
  const [chosenId, setChosenId] = useState(initialProject.id);
  const [drafts, setDrafts] = useState<Record<string, GoalDraft>>({});
  const projects = projectList.data ?? [initialProject];
  const chosen = projects.find((entry) => entry.id === chosenId);
  // 各项目独立保留本次弹窗内的目标草稿。切换项目后重新确认跨域目标。
  const goal = drafts[chosenId] ?? emptyGoal;
  const updateGoal = (patch: Partial<GoalDraft>) => setDrafts(prev => ({
    ...prev, [chosenId]: { ...(prev[chosenId] ?? emptyGoal), ...patch },
  }));
  return <PublishForm key={chosenId} {...props} project={chosen ?? initialProject} projects={projects}
    goal={goal} updateGoal={updateGoal} projectMissing={!chosen} onChooseProject={setChosenId} />;
}

function PublishForm({
  project, projects, projectMissing, onChooseProject, hosts, presetFilter, presetSummary, manualMode = false,
  meta, runnerPaused = false, onClose, onCreated, goal, updateGoal,
}: PublishDialogProps & {
  projects: Project[];
  projectMissing: boolean;
  onChooseProject: (id: string) => void;
  goal: GoalDraft;
  updateGoal: (patch: Partial<GoalDraft>) => void;
}) {
  const cloud = isCloudSaasMode();
  const quota = useResource<BatchQuota>(cloud ? "batches/quota" : null);
  const [sources, setSources] = useState<string[]>(manualMode ? ["blocked"] : ["workable", "unexplored"]);
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [limit, setLimit] = useState(manualMode ? "10" : "25");
  // 发布默认允许在有名额时保留页面供接管。
  const [skipHuman, setSkipHuman] = useState(false);
  const [autoReplenish, setAutoReplenish] = useState(true);
  const [runWhilePaused, setRunWhilePaused] = useState(true);
  const [showGoal, setShowGoal] = useState(false);
  const { targetUrl: goalTargetUrl, anchors: goalAnchorsText, note: goalNote } = goal;
  const [confirmedTarget, setConfirmedTarget] = useState("");
  const [showMixEditor, setShowMixEditor] = useState(false);
  const [customMix, setCustomMix] = useState<PublishMixConfig | null>(null);
  const mixDraft = customMix ?? normalizePublishMixClient(project.assets?.publishMix);
  const mixDirty = customMix !== null;
  const [clients, setClients] = useState<ExecutionClientOption[]>([]);
  const [clientState, setClientState] = useState<"loading" | "ready" | "error">("loading");
  const [refreshId, setRefreshId] = useState(0);
  const [targetClientId, setTargetClientId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    saasFetch("/api/bridge/clients")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { clients?: ExecutionClientOption[] } | null) => {
        if (!active) return;
        if (!Array.isArray(j?.clients)) {
          setClientState("error");
          return;
        }
        setClientState("ready");
        setClients(j.clients);
        const online = j.clients.filter((c) => c.online);
        if (!refreshId && online.length === 1) setTargetClientId(online[0].clientId);
      })
      .catch(() => { if (active) setClientState("error"); });
    return () => {
      active = false;
    };
  }, [refreshId]);
  const statuses = presetFilter
    ? presetFilter.statuses
    : manualMode
      ? ["blocked"]
      : sources.flatMap((source) => (source === "blocked" ? ["blocked", "unsupported"] : [source]));
  const blockCodes = presetFilter ? presetFilter.blockCodes : manualMode ? ["captcha_unsolvable"] : undefined;
  const effectiveLinkTypes = presetFilter ? presetFilter.linkTypes : linkTypes;
  const mixActive = !hosts && !effectiveLinkTypes?.length;
  const candidates = useResource<Page<Site>>(
    hosts
      ? null
      : `sites?${query({
          notPostedFor: project.id,
          search: presetFilter?.search,
          readiness: presetFilter?.readiness,
          status: statuses?.length ? statuses : presetFilter ? undefined : ["none"],
          blockCode: blockCodes,
          linkType: effectiveLinkTypes,
          tag: presetFilter?.tags?.map(String),
          tagged: presetFilter?.tagged,
          pageSize: 1,
          countOnly: "1",
        })}`,
  );
  const available = hosts ? hosts.length : candidates.data?.total ?? 0;
  const requested = hosts ? hosts.length : Math.max(0, Number(limit) || 0);
  const maxBatch = hosts ? quota.data?.maxManualHosts : quota.data?.maxBatchSize;
  const count = Math.min(available, requested, maxBatch ?? Infinity, quota.data?.remaining ?? Infinity);
  const selectedClient = clients.find(client => client.clientId === targetClientId);
  const missingClient = Boolean(targetClientId && clientState === "ready" && !selectedClient);
  const offline = cloud && clientState === "ready" && !(targetClientId ? selectedClient?.online : clients.some(client => client.online));
  const paused = cloud && (quota.data ? !quota.data.runnerEnabled || Boolean(quota.data.pausedKind) : runnerPaused);
  const target = parseTarget(goalTargetUrl.trim() || project.landingPageUrl.trim());
  const origin = parseTarget(project.landingPageUrl.trim())?.origin;
  const crossDomain = Boolean(target && origin !== target.origin);
  const confirmation = JSON.stringify([project.landingPageUrl, target?.href]);
  const parsedAnchors = goalAnchorsText.split(/[\n,，、]+/).map((s) => s.trim()).filter(Boolean);
  const goalError = !target ? "请填写以 http:// 或 https:// 开头、不含账号密码的推广页网址。"
    : parsedAnchors.length > 12 || parsedAnchors.some(a => a.length > 120) ? "最多填写 12 个锚文本，每个不超过 120 字。"
    : goalNote.trim().length > 1000 ? "建设目标说明最多 1000 字。" : null;
  const disabled = busy || !count || projectMissing || missingClient || Boolean(goalError) ||
    (crossDomain && confirmedTarget !== confirmation) || (cloud && (clientState === "loading" || (!quota.data && !quota.error)));

  const start = async () => {
    if (disabled) return;
    setBusy(true);
    setError(null);
    try {
      // 持久化项目配比。云端当前只保存配置，本地调度器在建批时应用。
      if (mixActive && mixDirty) {
        const normalizedMix = normalizePublishMixClient(mixDraft);
        await send<Project>(
          `projects/${project.id}`,
          {
            expectedLandingPageUrl: project.landingPageUrl,
            assetsPatch: { publishMix: normalizedMix },
          },
          "PATCH",
        );
      }
      // 直接传 filter + limit 由后端按“项目配比 + 高自动化成功率”智能排序一次选取，无需前端循环翻页拼列表。
      const includeBlocked = Boolean(
        manualMode ||
          sources.includes("blocked") ||
          presetFilter?.statuses?.some((s) => s === "blocked" || s === "unsupported") ||
          presetFilter?.blockCodes?.length,
      );
      const trimmedTargetUrl = goalTargetUrl.trim();
      const trimmedNote = goalNote.trim();
      const campaignGoal =
        trimmedTargetUrl || parsedAnchors.length || trimmedNote
          ? {
              ...(trimmedTargetUrl ? { targetUrl: trimmedTargetUrl } : {}),
              ...(parsedAnchors.length ? { anchorTexts: parsedAnchors } : {}),
              ...(trimmedNote ? { note: trimmedNote } : {}),
            }
          : undefined;
      const payload = hosts
        ? {
            kind: "publish",
            projectIds: [project.id],
            hosts: hosts.slice(0, count),
            includeBlocked: true,
            skipHuman,
            ...(targetClientId ? { targetClientId } : {}),
            ...(!cloud && runnerPaused ? { runWhilePaused } : {}),
            ...(campaignGoal ? { campaignGoal } : {}),
          }
        : {
            name: manualMode
              ? `重试验证遇阻站点${skipHuman ? "（无人值守）" : ""} · ${project.name}`
              : presetSummary
                ? `筛选发布（${presetSummary}）· ${project.name}`
                : undefined,
            kind: "publish",
            projectIds: [project.id],
            filter: presetFilter
              ? { ...presetFilter, notPostedFor: project.id }
              : { notPostedFor: project.id, statuses, ...(blockCodes ? { blockCodes } : {}), linkTypes },
            limit: count,
            includeBlocked,
            skipHuman,
            ...(!cloud && { autoReplenish }),
            ...(targetClientId ? { targetClientId } : {}),
            ...(!cloud && runnerPaused ? { runWhilePaused } : {}),
            ...(campaignGoal ? { campaignGoal } : {}),
          };
      const result = await send<Created>("batches", {
        ...payload,
        expectedLandingPageUrl: project.landingPageUrl,
      });
      const skipped = skippedText(result.skipped);
      const tail = cloud
        ? cloudBatchMessage(result, count, selectedClient?.hostname)
        : result.targetOnline === false
          ? "，目标电脑当前离线，上线后将自动执行。"
          : result.runningWhilePaused
            ? "，已单独开始执行本次任务（全局仍保持暂停，不会放行其他排队任务）。"
            : runnerPaused
              ? "，已加入队列。当前全局已暂停，恢复全部项目会同时放行其他排队任务。"
              : "，正在后台执行。";
      const mode = skipHuman ? "（无人值守模式）" : manualMode ? "（重试验证遇阻站点）" : "";
      onCreated(`已为 ${project.name} 安排 ${result.created} 个站点${mode}${skipped ? `（跳过：${skipped}）` : ""}${tail}`,
        result.projectId ?? project.id, result.batch?.id ?? result.batchId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
      if (cloud) void quota.refresh();
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {manualMode
              ? `重试验证遇阻站点 · ${project.name}`
              : hosts
                ? `发布到 ${hosts.length === 1 ? hosts[0] : `${hosts.length} 个站点`}`
                : `为 ${project.name} 发外链`}
          </DialogTitle>
          <DialogDescription>
            {manualMode
              ? "从此前验证遇阻的站点中选取本项目的发布目标。"
              : hosts ? "仅向选定站点提交，自动跳过本项目已安排的站点。"
              : cloud ? "在已连接的电脑自动提交，跳过本项目已安排的站点。"
              : "按配比和成功率选站，自动提交并核验。已发过的站点会跳过。"}
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error ?? (projectMissing ? "所选项目不存在，请重新选择。" : candidates.error) ?? goalError} />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">项目</span>
          <select
            className="h-8 min-w-0 max-w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            value={projectMissing ? "" : project.id}
            disabled={busy}
            onChange={(e) => onChooseProject(e.target.value)}
            aria-label="项目"
          >
            {projectMissing && <option value="" disabled>请选择项目</option>}
            {projects.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
          {projects.length > 1 && <span className="text-xs text-muted-foreground">各项目草稿保留到弹窗关闭</span>}
          {hosts && <span className="text-xs text-muted-foreground">手动选定站点可忽略历史阻塞标记</span>}
        </div>
        {(cloud || clients.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">执行电脑</span>
            <select
              className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              value={targetClientId}
              disabled={busy || clientState !== "ready"}
              onChange={(e) => setTargetClientId(e.target.value)}
              aria-label="执行电脑"
            >
              <option value="">
                {clientState === "loading" ? "正在检查设备…" : clientState === "error" ? "自动分配（设备状态未知）" :
                  `自动分配（负载最低的在线电脑 · ${clients.filter((c) => c.online).length} 台在线）`}
              </option>
              {missingClient && <option value={targetClientId} disabled>所选设备已失效，请重新选择</option>}
              {clients.map((c) => (
                <option key={c.clientId} value={c.clientId}>
                  {c.online
                    ? `[在线] ${c.hostname}（执行中 ${c.activeJobs}）`
                    : `[离线] ${c.hostname}（等待上线）`}
                </option>
              ))}
            </select>
            {cloud && <Button variant="ghost" size="sm" disabled={busy || clientState === "loading"} onClick={() => {
              setClientState("loading");
              setRefreshId(id => id + 1);
              void quota.refresh();
              void candidates.refresh();
            }}>刷新</Button>}
            {selectedClient && <p className="w-full text-xs text-muted-foreground">绑定当前授权，重新授权后旧任务可能仍在等原连接。</p>}
          </div>
        )}
        <div className="rounded-lg border bg-muted/20 p-2.5 text-xs">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 text-left font-medium text-foreground"
            onClick={() => setShowGoal((open) => !open)}
          >
            <span className="flex items-center gap-1.5">
              <Target className="size-3.5 shrink-0 text-primary" />
              <span>更改推广页或锚文本（可选）</span>
            </span>
            <span className="flex items-center gap-1 text-[11px] font-normal text-muted-foreground">
              {(goalTargetUrl.trim() || goalAnchorsText.trim() || goalNote.trim()) && (
                <span className="text-primary">已配置</span>
              )}
              {showGoal ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </span>
          </button>
          {showGoal && (
            <div className="mt-2.5 space-y-2.5 border-t pt-2.5">
              <div className="space-y-1">
                <label htmlFor="goal-target-url" className="block font-medium text-foreground">
                  推广目标页 URL
                </label>
                <Input
                  id="goal-target-url"
                  value={goalTargetUrl}
                  onChange={(e) => { updateGoal({ targetUrl: e.target.value }); setConfirmedTarget(""); }}
                  placeholder={project.landingPageUrl}
                  className="h-8 text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  留空默认推主落地页；填写具体内页地址（如专题页、功能页、文章页）即直接为该内页发外链。
                </p>
              </div>
              <div className="space-y-1">
                <label htmlFor="goal-anchors" className="block font-medium text-foreground">
                  指定锚文本
                </label>
                <Input
                  id="goal-anchors"
                  value={goalAnchorsText}
                  onChange={(e) => updateGoal({ anchors: e.target.value })}
                  placeholder="例如：AI music video generator, beat-synced MV maker（多个用逗号分隔）"
                  className="h-8 text-xs"
                />
                <p className="text-[11px] text-muted-foreground">留空沿用项目默认锚文本；填入后会优先从中挑选自然嵌入。</p>
              </div>
              <div className="space-y-1">
                <label htmlFor="goal-note" className="block font-medium text-foreground">
                  建设目标说明
                </label>
                <Textarea
                  id="goal-note"
                  rows={2}
                  value={goalNote}
                  onChange={(e) => updateGoal({ note: e.target.value })}
                  placeholder="例如：重点突出单镜头重绘和 4K 导出卖点，面向独立音乐人社区自然推荐。"
                  className="text-xs"
                />
              </div>
            </div>
          )}
        </div>
        {hosts ? (
          <p className="text-sm">
            已选择 <b>{hosts.length}</b> 个站点：{hosts.slice(0, 5).join("、")}
            {hosts.length > 5 ? " 等" : ""}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted-foreground">发送数量</span>
              {QUICK_LIMITS.map((preset) => (
                <Button key={preset} size="sm" variant={limit === preset ? "default" : "outline"} type="button" onClick={() => setLimit(preset)}>
                  {preset} 个
                </Button>
              ))}
              <Input className="w-20" inputMode="numeric" aria-label="自定义数量" value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ""))} />
              <span className="text-xs text-muted-foreground">共 {candidates.data ? available : "…"} 个可用</span>
            </div>

            <UnattendedOption checked={skipHuman} onChange={setSkipHuman} />

            {presetFilter ? (
              <p className="rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                筛选范围：{presetSummary || "当前外链库筛选结果"}（已排除本项目已安排的站点，{cloud ? "按站点状态和更新时间" : "按高自动化成功率"}取前 {count} 个）
              </p>
            ) : null}
            <details className="space-y-3 rounded-lg border px-3 py-2">
              <summary className="cursor-pointer text-xs font-medium">
                高级选项 · {presetFilter || manualMode ? "" : "来源与类型、"}{mixActive ? "项目配比、" : ""}失败补站
                {(mixDirty || linkTypes.length > 0 || (!manualMode && (sources.includes("blocked") || sources.length !== 2))) &&
                  <span className="text-primary">（已调整）</span>}
              </summary>
              {!presetFilter && !manualMode && (
                <div className="mt-2 flex flex-col gap-2 rounded-lg border p-3">
                  {SOURCES.map((source) => (
                    <label key={source.value} className="flex cursor-pointer items-start gap-2.5 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={sources.includes(source.value)}
                        onChange={(e) => setSources((prev) => (e.target.checked ? [...prev, source.value] : prev.filter((v) => v !== source.value)))}
                      />
                      <span>
                        <span>{source.label}</span>
                        <span className="block text-xs text-muted-foreground">{cloud && source.value === "workable" ? "云端优先选择这类站点，逐步执行提交" : source.hint}</span>
                      </span>
                    </label>
                  ))}
                  <div className="pt-1">
                    <MultiFilter label="限定外链类型" values={linkTypes} onChange={setLinkTypes} options={(meta?.linkTypes ?? []).map((value) => ({ value, label: value }))} />
                  </div>
                </div>
              )}
              {/* 项目级外链类型配比摘要 + 按需展开调整（仅在未显式限定 linkTypes 时生效） */}
              {mixActive && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <SlidersHorizontal className="size-3.5 shrink-0 text-primary" />
                      <span>
                        当前项目配比：<b className="font-medium text-foreground">{formatMixSummary(mixDraft)}</b>
                        {mixDirty && <span className="ml-1 text-primary">（发送时自动保存）</span>}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="shrink-0 font-medium text-primary hover:underline"
                      onClick={() => setShowMixEditor((v) => !v)}
                    >
                      {showMixEditor ? "收起配比" : "调整比例"}
                    </button>
                  </div>
                  {cloud && <p className="text-xs text-muted-foreground">云端可保存项目配比，目前仅本地执行时按配比选站。需要限定类型时，请使用站点筛选。</p>}
                  {showMixEditor && (
                    <PublishMixEditor
                      compact
                      value={mixDraft}
                      sampleTotal={count || Number(limit) || 25}
                      onChange={setCustomMix}
                    />
                  )}
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" disabled={cloud} checked={!cloud && autoReplenish} onChange={(e) => setAutoReplenish(e.target.checked)} />
                明确失败自动补站{cloud ? "（仅本地支持，云端失败后不自动补站）" : "（按类目配比补齐目标数量，避免坏站占名额）"}
              </label>
            </details>
          </div>
        )}
        {hosts && <UnattendedOption checked={skipHuman} onChange={setSkipHuman} />}
        {!cloud && runnerPaused && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={runWhilePaused} onChange={(e) => setRunWhilePaused(e.target.checked)} />
            仅执行本次任务（保持全局暂停，不放行队列里其他任务）
          </label>
        )}
        <DialogFooter className="flex-col py-3 sm:flex-col sm:items-stretch">
          <div className="max-h-[22dvh] space-y-1 overflow-y-auto text-xs leading-relaxed" aria-live="polite">
            <p className="break-all"><strong>{project.name}</strong> · 推广页 {target?.href || "请检查目标网址"}</p>
            {crossDomain && (
              <label className="flex cursor-pointer items-start gap-2 text-amber-800 dark:text-amber-300">
                <input type="checkbox" className="mt-1" checked={confirmedTarget === confirmation} disabled={busy}
                  onChange={e => setConfirmedTarget(e.target.checked ? confirmation : "")} />
                <span className="break-all">推广页与项目原地址 {origin ?? project.landingPageUrl} 不同源。我确认本批推广 {target?.origin}。</span>
              </label>
            )}
            {cloud && quota.data && <p>
              {maxBatch != null ? `单批最多 ${maxBatch} 个` : "手动选站"}
              {quota.data.remaining != null ? ` · 队列剩余 ${quota.data.remaining}/${quota.data.maxQueuedJobs} 个名额` : ` · 已排队 ${quota.data.queued} 个`}
            </p>}
            {cloud && quota.error && <p>暂时无法确认最新额度和暂停状态，请刷新。实际数量以建批结果为准。</p>}
            {count < requested && (hosts || candidates.data) && <p className="font-medium">
              {count === 0 ? quota.data?.remaining === 0 ? "队列已满，请等已有任务执行后再创建。" : "没有符合条件的站点，请调整筛选。"
                : hosts ? `本次仅安排已选列表的前 ${count} 个，其余 ${requested - count} 个未安排。`
                : `按可用站点和当前额度，本次最多安排 ${count} 个。`}
            </p>}
            {paused && <p className="font-medium">云端当前暂停，本次只排队。{quota.data?.pausedReason || "恢复全局执行会同时放行其他项目。"}</p>}
            {cloud && clientState === "error" && <p>设备状态未知，请刷新检查。没有在线电脑时任务会等待连接。</p>}
            {offline && <p className="font-medium">{targetClientId ? "指定电脑离线，队列将等待该电脑连接。" : "没有在线电脑，可先排队。请从顶部运行状态菜单接入执行电脑。"}</p>}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button className="max-sm:flex-1" disabled={disabled} onClick={() => void start()}>
              {busy && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
              {paused || offline || (!cloud && runnerPaused && !runWhilePaused) ? "加入队列" : cloud ? "安排发布" : "开始发送"} {count} 个站点
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ExploreDialog({
  hosts,
  filter,
  total,
  summary,
  onClose,
  onCreated,
}: {
  hosts?: string[];
  filter?: SiteFilterPayload;
  total?: number;
  summary?: string;
  onClose: () => void;
  onCreated: (message: string) => void;
}) {
  const maxCount = hosts ? hosts.length : Math.max(0, total ?? 0);
  const [limit, setLimit] = useState(String(Math.min(maxCount || 25, 25)));
  const [skipHuman, setSkipHuman] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = hosts ? hosts.length : Math.min(maxCount, Math.max(0, Number(limit) || 0));
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const payload = hosts
        ? { kind: "explore", hosts, skipHuman }
        : { kind: "explore", name: summary ? `筛选探索（${summary}）` : undefined, filter, limit: count, skipHuman };
      const result = await send<Created>("batches", payload);
      const tail = result.runningWhilePaused ? "（已单独开始探索，全局仍保持暂停）。" : "。";
      onCreated(`已安排探索 ${result.created} 个站点${skipHuman ? "（无人值守）" : ""}${Object.keys(result.skipped).length ? `（跳过：${skippedText(result.skipped)}）` : ""}${tail}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>探索 {hosts ? `${hosts.length} 个站点` : `筛选结果（共 ${maxCount} 个）`}</DialogTitle>
          <DialogDescription>AI 打开站点，判断外链类型、登录方式、审核和必填字段，写入流程笔记；不会发布任何内容。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        {!hosts && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">探索数量</span>
            {QUICK_LIMITS.map((preset) => (
              <Button key={preset} size="sm" variant={limit === preset ? "default" : "outline"} type="button" onClick={() => setLimit(preset)}>
                {preset} 个
              </Button>
            ))}
            <Input className="w-20" inputMode="numeric" aria-label="自定义探索数量" value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ""))} />
            <span className="text-xs text-muted-foreground">最多 {maxCount} 个</span>
          </div>
        )}
        <UnattendedOption checked={skipHuman} onChange={setSkipHuman} />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy || !count} onClick={() => void start()}>
            {busy && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
            开始探索 {count} 个站点
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AddSiteDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (host: string) => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const site = await send<{ sourceHost: string }>("sites", { url, waitPrescreen: true });
      onAdded(site.sourceHost);
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加失败");
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>添加站点</DialogTitle>
          <DialogDescription>
            填写可以放外链的页面地址（文章页、提交页、注册页都可以）。录入时会自动过一遍零 Token 存活与入口预筛，死链自动标阻塞，存活站自动打入口、主题与语种标签。
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/submit" />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button disabled={!url || busy} onClick={() => void add()}>
            {busy && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
            {busy ? "预筛并添加中…" : "添加"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
