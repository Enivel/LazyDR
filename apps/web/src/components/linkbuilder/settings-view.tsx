"use client";

import Link from "next/link";
import { useState } from "react";
import {
  AppWindow,
  Ban,
  Bell,
  BellRing,
  Bot,
  Check,
  FolderCog,
  KeyRound,
  Laptop,
  LoaderCircle,
  MousePointerClick,
  PlugZap,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { isLocalWorkbench, send, usageText, type Health } from "./api";
import { BlacklistDialog } from "./blacklist-dialog";
import { BrowserSpacesDialog } from "./browser-spaces-dialog";
import { ErrorNotice } from "./common";
import { CommunityLibrary, CommunityTokenManager } from "./community-library";
import { DataForSeoPanel, type DataForSeoFeatureTarget } from "./dataforseo-dialog";
import { type RunnerController } from "./global-bar";
import { type ModelTestResult } from "./model-config-dialog";
import { ProjectsPanel } from "./projects";

/**
 * 独立系统设置页：
 * 收口原本散落在全局顶栏与侧栏底部的全部系统级配置、浏览器账号维护、云端接入与规则管理，
 * 保留 100% 既有能力与实时热生效逻辑，让主工作区顶栏回归纯净单行。
 */
export function SettingsView({
  ctrl,
  version,
  onChanged,
  onOpenJob,
  onNavigateFeature,
}: {
  ctrl: RunnerController;
  version: number;
  onChanged: () => void;
  onOpenJob?: (id: string) => void;
  onNavigateFeature?: (target: DataForSeoFeatureTarget) => void;
}) {
  const localAdmin = isLocalWorkbench();
  const runner = ctrl.runner;
  const modelConfig = ctrl.health?.model;
  const spaces = runner?.browser.spaces;
  const zombieSpaces = spaces?.zombie ?? 0;
  const managedSpaces = (spaces?.active ?? 0) + (spaces?.waitingHuman ?? 0) + (spaces?.zombie ?? 0) + (spaces?.pinned ?? 0);

  // 并发设置表单草稿（未编辑时直接展示后端实时通道值，编辑时不被轮询覆盖）
  const serverFast = runner?.channels?.ego_fast.concurrency ?? 3;
  const serverInteractive = runner?.channels?.ego_interactive.concurrency ?? 2;
  const serverHttp = runner?.channels?.http.concurrency ?? 50;

  const [concDraft, setConcDraft] = useState<{ fast: string; inter: string; http: string } | null>(null);
  const [concSaving, setConcSaving] = useState(false);
  const [concError, setConcError] = useState<string | null>(null);

  const [modelTesting, setModelTesting] = useState(false);
  const [modelTest, setModelTest] = useState<ModelTestResult | null>(null);
  const [modelTestError, setModelTestError] = useState<string | null>(null);

  const [dialog, setDialog] = useState<"spaces" | "blacklist" | "projects" | null>(null);

  const modelKey = JSON.stringify([modelConfig?.model, modelConfig?.endpoint, modelConfig?.unrestricted]);
  const [testedModel, setTestedModel] = useState(modelKey);
  if (testedModel !== modelKey) {
    setTestedModel(modelKey);
    setModelTest(null);
    setModelTestError(null);
  }

  const runModelTest = async () => {
    setModelTesting(true);
    setModelTest(null);
    setModelTestError(null);
    try {
      const result = await send<ModelTestResult>("model-config/test", {});
      setModelTest(result);
      onChanged();
    } catch (e) {
      setModelTestError(e instanceof Error ? e.message : "测试失败");
    } finally {
      setModelTesting(false);
    }
  };

  const egoFast = concDraft?.fast ?? String(serverFast);
  const egoInteractive = concDraft?.inter ?? String(serverInteractive);
  const httpConc = concDraft?.http ?? String(serverHttp);
  const concDirty = concDraft !== null;

  const updateDraft = (patch: Partial<{ fast: string; inter: string; http: string }>) => {
    setConcDraft((prev) => ({
      fast: prev?.fast ?? String(serverFast),
      inter: prev?.inter ?? String(serverInteractive),
      http: prev?.http ?? String(serverHttp),
      ...patch,
    }));
  };

  const fastNum = Math.max(1, Math.min(10, Math.floor(Number(egoFast) || 3)));
  const interNum = Math.max(1, Math.min(6, Math.floor(Number(egoInteractive) || 2)));
  const httpNum = Math.max(1, Math.min(100, Math.floor(Number(httpConc) || 50)));
  const egoTotal = fastNum + interNum;

  const saveConcurrency = async () => {
    setConcSaving(true);
    setConcError(null);
    try {
      const result = await send<Health["runner"]>(
        "runner/config",
        {
          egoFastConcurrency: fastNum,
          egoInteractiveConcurrency: interNum,
          httpConcurrency: httpNum,
        },
        "PATCH",
      );
      setConcDraft(null);
      const applied = result.channels;
      ctrl.setNotice(applied
        ? `当前并发 · Ego ${applied.ego_fast.concurrency}+${applied.ego_interactive.concurrency}，纯 HTTP ${applied.http.concurrency}。`
        : "已提交并发配置，等待服务端确认。");
      onChanged();
    } catch (e) {
      setConcError(e instanceof Error ? e.message : "保存并发配置失败");
    } finally {
      setConcSaving(false);
    }
  };

  const googleSignedOut = ctrl.googleState === "signed_out";
  const googleManualLogin = Boolean(runner?.browser.manualLogin);

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="ws-surface flex flex-col justify-between gap-4 rounded-2xl p-5">
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#dff4ff] text-[#0284c7]">
                  <KeyRound className="size-4" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold">执行设备与 Google 登录</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {ctrl.cloud ? "云端负责调度，已接入的电脑使用 Ego 浏览器执行任务。" : "管理专用浏览器登录状态与任务窗口。"}
                  </p>
                </div>
              </div>
              {googleManualLogin ? (
                <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                  等待完成登录
                </Badge>
              ) : googleSignedOut ? (
                <Badge variant="destructive">需要登录</Badge>
              ) : ctrl.googleState === "ok" ? (
                <Badge variant="secondary" className="text-emerald-700 dark:text-emerald-400">登录已确认</Badge>
              ) : (
                <Badge variant="outline">登录待确认</Badge>
              )}
            </div>

            <div className="divide-y divide-[#edf2f7] rounded-xl border border-[#e2e8f0] bg-[#f7fbff]/80 px-3 text-xs">
              {ctrl.cloud && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div>
                    <p className="font-medium text-foreground">执行电脑</p>
                    <p className="text-muted-foreground">
                      {ctrl.deviceState === "online" ? "已有在线电脑" : ctrl.deviceState === "offline" ? "当前没有在线电脑，任务将排队等待" : "尚未确认连接状态"}
                    </p>
                  </div>
                  <Button size="sm" variant="outline" onClick={ctrl.openDevices}>
                    <Laptop data-icon="inline-start" />{ctrl.deviceState === "offline" ? "接入电脑" : "管理设备"}
                  </Button>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="font-medium text-foreground">Google 账号会话</p>
                  <p className="text-muted-foreground">{ctrl.cloud ? "在执行电脑的 Ego 中登录，执行时检查会话。" : "发布与 OAuth 快捷登录共用专用浏览器登录态"}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {googleManualLogin && (
                    <Button size="sm" disabled={ctrl.busy} onClick={() => void ctrl.confirmGoogleLogin()}>
                      确认登录并恢复全部项目
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={ctrl.busy || googleManualLogin}
                    onClick={() => void ctrl.openGoogleLogin()}
                  >
                    <KeyRound data-icon="inline-start" />
                    {ctrl.cloud ? "查看登录步骤" : "登录 Google"}
                  </Button>
                </div>
              </div>

            </div>
          </div>
        </section>

        <section className="ws-surface flex flex-col justify-between gap-4 rounded-2xl p-5">
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#dff4ff] text-[#0284c7]">
                  {modelConfig?.unrestricted ? (
                    <ShieldAlert className="size-4 text-destructive" />
                  ) : (
                    <Bot className="size-4" />
                  )}
                </span>
                <div>
                  <h2 className="text-sm font-semibold">模型与 API 配置</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {ctrl.cloud ? "使用平台托管模型或自己的 API Key，可测试连通性。" : "管理模型接口、API Key、连通性测试与无限制模式。"}
                  </p>
                </div>
              </div>
              {!modelConfig ? <Badge variant="outline">状态待确认</Badge> : modelConfig.unrestricted ? (
                <Badge variant="destructive">无限制模式</Badge>
              ) : modelConfig?.configured ? (
                <Badge variant="secondary" className="text-emerald-700 dark:text-emerald-400">已配置</Badge>
              ) : (
                <Badge variant="destructive">未配置</Badge>
              )}
            </div>

            <div className="divide-y divide-[#edf2f7] rounded-xl border border-[#e2e8f0] bg-[#f7fbff]/80 px-3 text-xs">
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted-foreground">当前模型</span>
                <span className="font-mono font-medium text-foreground">{modelConfig?.model ?? "读取中…"}</span>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted-foreground">今日模型消耗</span>
                <span className="tabular-nums text-foreground">{usageText(ctrl.usage?.today)}</span>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted-foreground">累计模型消耗</span>
                <span className="tabular-nums text-muted-foreground">{usageText(ctrl.usage?.total)}</span>
              </div>
            </div>

            <ErrorNotice message={modelTestError} />
            {modelTest && (
              <div
                className={cn(
                  "rounded-xl border px-3 py-2 text-xs",
                  modelTest.ok
                    ? "border-emerald-500/40 bg-emerald-500/5"
                    : "border-destructive/40 bg-destructive/5",
                )}
              >
                {modelTest.ok ? (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                      <Check className="size-3.5 shrink-0" />
                      <span>
                        连通正常 · {modelTest.ms} ms
                        {modelTest.model ? ` · ${modelTest.model}` : ""}
                      </span>
                    </div>
                    {(modelTest.endpoint || modelTest.unrestricted) && (
                      <div className="break-all text-muted-foreground">
                        {modelTest.endpoint ? `端点 ${modelTest.endpoint}` : ""}
                        {modelTest.unrestricted
                          ? `${modelTest.endpoint ? " · " : ""}已注入无限制提示词`
                          : ""}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    <div className="font-medium text-destructive">连通失败 · {modelTest.ms} ms</div>
                    <div className="break-all text-muted-foreground">{modelTest.error}</div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <span className="text-xs text-muted-foreground">
              {ctrl.cloud ? modelConfig?.provider === "platform" ? "平台托管" : modelConfig?.provider === "custom" ? "使用自己的密钥" : "等待模型信息" : modelConfig?.unrestricted ? "验证码将优先尝试自动通过" : "标准安全策略运行"}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={modelTesting || !modelConfig}
                onClick={() => void runModelTest()}
              >
                {modelTesting ? (
                  <LoaderCircle data-icon="inline-start" className="animate-spin" />
                ) : (
                  <PlugZap data-icon="inline-start" />
                )}
                {modelTesting ? "测试中…" : "测试连通"}
              </Button>
              <Button size="sm" variant="outline" onClick={ctrl.openModelConfig}>
                <Bot data-icon="inline-start" />
                打开 API 配置
              </Button>
            </div>
          </div>
        </section>
      </div>

      {localAdmin && <CommunityLibrary ctrl={ctrl} />}
      {!ctrl.cloud && <DataForSeoPanel version={version} onChanged={onChanged} onNavigateFeature={onNavigateFeature} />}

      <section className="ws-surface rounded-2xl p-5">
        <div className="mb-3">
          <h2 className="text-sm font-semibold">通知与项目管理</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            这里的设置对所有项目生效，切换顶部项目不会改变设置范围。
          </p>
        </div>

        <div className="divide-y divide-[#edf2f7] rounded-xl border border-[#e2e8f0] bg-[#f7fbff]/80 px-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-2.5">
              {ctrl.desktopNotify ? (
                <BellRing className="size-4 text-primary" />
              ) : (
                <Bell className="size-4 text-muted-foreground" />
              )}
              <div>
                <p className="font-medium text-foreground">验证码等待处理桌面提醒</p>
                <p className="text-muted-foreground">遇到 Cloudflare / 图形验证码需要人工介入时，推送系统桌面通知</p>
              </div>
            </div>
            <Button
              size="sm"
              variant={ctrl.desktopNotify ? "secondary" : "outline"}
              onClick={() => void ctrl.toggleDesktopNotify()}
            >
              {ctrl.desktopNotify ? "已开启（点击关闭）" : "开启桌面提醒"}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-2.5">
              <FolderCog className="size-4 text-muted-foreground" />
              <div>
                <p className="font-medium text-foreground">项目资料批量管理</p>
                <p className="text-muted-foreground">统一查看全部项目的资料与已发站点，编辑简介和联系邮箱</p>
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={() => setDialog("projects")}>
              管理项目资料
            </Button>
          </div>

        </div>
      </section>

      <details className="ws-surface rounded-2xl p-5">
        <summary className="cursor-pointer text-sm font-semibold">
          高级设置 <span className="ml-2 text-xs font-normal text-muted-foreground">
            {ctrl.cloud ? "并发、窗口与 MCP 密钥" : "并发、窗口、MCP、黑名单与站点方案"}
          </span>
        </summary>
        <div className="mt-3 divide-y rounded-xl border px-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-2.5">
              <Laptop className="size-4 text-muted-foreground" />
              <div>
                <p className="font-medium text-foreground">{localAdmin ? "本地 Skill 接入" : "云端设备与 MCP"}</p>
                <p className="text-muted-foreground">{localAdmin ? "复制指令给这台 Mac 上的 AI 助手，无需登录或密钥。" : "添加电脑、获取 AI 助手接入说明或管理访问密钥"}</p>
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={ctrl.openDevices}>{localAdmin ? "接入指令" : "设备与密钥管理"}</Button>
          </div>
          {!localAdmin && <CommunityTokenManager />}
          {runner?.browser.driver === "ego" && (
            <div className="flex items-center justify-between gap-3 py-2.5">
              <div>
                <p className="font-medium text-foreground">
                  Ego Lite 窗口管理
                  {zombieSpaces > 0 && (
                    <span className="ml-1.5 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive tabular-nums">
                      {zombieSpaces} 个僵尸窗口
                    </span>
                  )}
                </p>
                <p className="text-muted-foreground tabular-nums">
                  {spaces ? `当前托管 ${managedSpaces} 个窗口` : "点击管理窗口查看实时列表"}
                </p>
              </div>
              <Button
                size="sm"
                variant={zombieSpaces > 0 ? "secondary" : "outline"}
                disabled={ctrl.cloud && ctrl.deviceState === "offline"}
                onClick={() => setDialog("spaces")}
              >
                <AppWindow data-icon="inline-start" />
                管理窗口
              </Button>
            </div>
          )}
        </div>
        {ctrl.cloud ? (
          <p className="mt-3 text-sm text-muted-foreground">
            {runner ? `每台在线电脑最多同时执行 ${runner.concurrency} 个任务。并发由平台管理。` : "等待云端返回并发配置。"}
            本地分通道并发、黑名单编辑和站点视觉方案仅在本地工作台提供。
          </p>
        ) : (
          <>
            <section className="ws-surface flex flex-col justify-between gap-4 rounded-2xl p-5">
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#dff4ff] text-[#0284c7]">
                      <SlidersHorizontal className="size-4" />
                    </span>
                    <div>
                      <h2 className="text-sm font-semibold">调度器并发</h2>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        调整桌面 Ego 浏览器与纯 HTTP 直调的并发上限，保存后热生效并持久记住。
                      </p>
                    </div>
                  </div>
                  <Badge variant="secondary" className="shrink-0 tabular-nums">
                    {runner?.channels ? `Ego ${serverFast}+${serverInteractive} · HTTP ${serverHttp}` : "实际并发待确认"}
                  </Badge>
                </div>

                <ErrorNotice message={concError} />
                {!runner?.channels && <p className="text-xs text-muted-foreground">以下为建议值，当前并发仍待确认。</p>}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="space-y-1">
                    <span className="block text-xs font-medium">Ego 极速（1~10）</span>
                    <Input
                      type="number"
                      min={1}
                      max={10}
                      className="h-8 tabular-nums"
                      value={egoFast}
                      onChange={(e) => updateDraft({ fast: e.target.value })}
                    />
                    <span className="block text-[11px] text-muted-foreground tabular-nums">
                      回放常驻 · 活跃 {runner?.channels?.ego_fast.active ?? "—"}
                    </span>
                  </label>
                  <label className="space-y-1">
                    <span className="block text-xs font-medium">Ego 交互（1~6）</span>
                    <Input
                      type="number"
                      min={1}
                      max={6}
                      className="h-8 tabular-nums"
                      value={egoInteractive}
                      onChange={(e) => updateDraft({ inter: e.target.value })}
                    />
                    <span className="block text-[11px] text-muted-foreground tabular-nums">
                      首次探索 · 活跃 {runner?.channels?.ego_interactive.active ?? "—"}
                    </span>
                  </label>
                  <label className="space-y-1">
                    <span className="block text-xs font-medium">纯 HTTP（1~100）</span>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      className="h-8 tabular-nums"
                      value={httpConc}
                      onChange={(e) => updateDraft({ http: e.target.value })}
                    />
                    <span className="block text-[11px] text-muted-foreground tabular-nums">
                      免浏览器 · 活跃 {runner?.channels?.http.active ?? "—"}
                    </span>
                  </label>
                </div>

                <div
                  className={cn(
                    "rounded-lg border px-3 py-2 text-xs",
                    egoTotal > 8
                      ? "border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200"
                      : "bg-muted/40 text-muted-foreground",
                  )}
                >
                  按此配置，桌面 Ego 同时最多执行 <strong className="text-foreground tabular-nums">{egoTotal}</strong> 个标签（推荐 <strong>3 + 2 = 5</strong>）。
                  {egoTotal > 8
                    ? " 超过 8 个在单机上可能导致 Ego 响应变慢，建议保持在 3+2 ~ 5+3 之间。"
                    : " 遇到 Ego 退出或连续建窗超时会自动暂停，不再强行拉起。"}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={concSaving}
                  onClick={() => setConcDraft({ fast: "3", inter: "2", http: "50" })}
                >
                  恢复推荐 (3+2)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={concSaving || !concDirty}
                  onClick={() => void saveConcurrency()}
                >
                  {concSaving && <LoaderCircle className="animate-spin" data-icon="inline-start" />}
                  {concSaving ? "保存中…" : "保存并生效"}
                </Button>
              </div>
            </section>
            <div className="divide-y divide-[#edf2f7] text-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex items-center gap-2.5">
                  <Ban className="size-4 text-muted-foreground" />
                  <div>
                    <p className="font-medium text-foreground">域名黑名单</p>
                    <p className="text-muted-foreground">黑名单域名自动从外链库总数、统计指标与自动发布队列中排除</p>
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => setDialog("blacklist")}>
                  管理域名黑名单
                </Button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex items-center gap-2.5">
                  <MousePointerClick className="size-4 text-muted-foreground" />
                  <div>
                    <p className="font-medium text-foreground">站点视觉方案编排</p>
                    <p className="text-muted-foreground">可视化标注与调试复杂站点的锚点与点击区域方案</p>
                  </div>
                </div>
                <Link
                  href="/publish/schemes"
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium text-foreground shadow-2xs transition hover:bg-muted"
                >
                  打开站点方案
                </Link>
              </div>
            </div>
          </>
        )}
      </details>

      {dialog === "spaces" && (
        <BrowserSpacesDialog
          onClose={() => setDialog(null)}
          onChanged={onChanged}
          onNotice={(msg) => ctrl.setNotice(msg)}
          onOpenJob={(id) => {
            setDialog(null);
            onOpenJob?.(id);
          }}
        />
      )}
      {dialog === "blacklist" && (
        <BlacklistDialog onClose={() => setDialog(null)} onChanged={onChanged} />
      )}
      {dialog === "projects" && (
        <Dialog open onOpenChange={(open) => !open && setDialog(null)}>
          <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>管理项目</DialogTitle>
            </DialogHeader>
            <ProjectsPanel version={version} onChanged={onChanged} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
