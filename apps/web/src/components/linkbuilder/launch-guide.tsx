"use client";

import { Check, Globe, Laptop, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CreateProjectActions } from "./project-prompt";
import type { RunnerController } from "./global-bar";
import type { ProjectWithCounts } from "./api";

export function firstPublishProject(project: ProjectWithCounts | null, projects: ProjectWithCounts[]) {
  const candidate = project ?? (projects.length === 1 ? projects[0] : null);
  if (!candidate || candidate.dailyQuota?.autoEnabled || Object.values(candidate.counts).some((n) => n > 0)) return null;
  return candidate;
}

/** 只展示当前还缺的准备工作，离线也允许建项目和排队。 */
export function LaunchGuide({
  ctrl, project, onCreate, onPublish, onPlan,
}: {
  ctrl: RunnerController;
  project?: ProjectWithCounts;
  onCreate?: () => void;
  onPublish?: () => void;
  onPlan?: () => void;
}) {
  const offline = ctrl.deviceState === "offline";
  const unconfirmed = ctrl.deviceState === "unknown";
  const signedOut = ctrl.googleState === "signed_out";
  const modelMissing = ctrl.health?.model.configured === false;
  const prepared = !offline && !unconfirmed && !modelMissing;

  if (!project) {
    return (
      <section className="ws-surface overflow-hidden rounded-2xl" aria-label="首次使用">
        <div className="border-b border-sky-100 bg-linear-to-r from-sky-50 via-white to-white p-5 sm:p-8">
          <div className="mb-4 inline-flex size-10 items-center justify-center rounded-xl bg-sky-100 text-sky-700"><Globe className="size-5" /></div>
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">你想推广哪个网站？</h1>
          <p className="mt-2 max-w-lg text-sm leading-6 text-muted-foreground">
            复制提示词给 AI 助手，说一下项目名称和官网，就能建好项目。建好后回这里看报表。新建项目不会发外链。
          </p>
          {onCreate && <CreateProjectActions size="lg" className="mt-5 flex flex-wrap items-center gap-2" onManual={onCreate} />}
        </div>
        <div className="grid divide-y text-sm sm:grid-cols-2 sm:divide-x sm:divide-y-0">
          <div className="flex items-start gap-3 p-5 sm:p-7">
            <Laptop className="mt-0.5 size-4 shrink-0 text-sky-700" />
            <div>
              <h2 className="font-medium">{ctrl.cloud ? offline ? "还未连接执行电脑" : unconfirmed ? "执行电脑状态待确认" : "执行电脑已连接" : "在本机执行发布"}</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {ctrl.cloud ? "发布时需要运行 Ego 浏览器的电脑在线。离线期间可先准备任务。" : "发布时请保持本地服务运行。需要登录时，按提示在专用浏览器完成登录。"}
              </p>
              {ctrl.cloud && <button type="button" onClick={ctrl.openDevices} className="mt-2 text-xs font-medium text-sky-700 hover:underline">{offline ? "连接执行电脑" : "管理执行电脑"} →</button>}
            </div>
          </div>
          <div className="flex items-start gap-3 p-5 sm:p-7">
            <Send className="mt-0.5 size-4 shrink-0 text-sky-700" />
            <div>
              <h2 className="font-medium">回工作台看报表</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">概览看上线趋势和审核进度；需要你介入的任务可到「项目与发布 → 待处理」。已上线链接可以单独复制。</p>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const tip = offline ? "连接执行电脑后，排队的任务才能开始。" :
    unconfirmed ? "还未确认执行电脑的连接状态。" :
    signedOut ? "请在发布浏览器中登录 Google，再检查会话。" :
    modelMissing ? "配置模型后，才能自动生成发布内容。" :
    ctrl.runner && (!ctrl.runner.enabled || ctrl.runner.pausedKind) ? "执行已暂停，仍可先准备发布任务。" :
    "选择推广页面和站点数量，确认后系统将自动提交并核验。";
  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3">
      <div className="min-w-0 space-y-1">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold"><Check className="size-4 shrink-0 text-emerald-600" />
          <span className="truncate">{project.name} · 项目已创建</span>
        </h2>
        <p className="text-xs leading-5 text-muted-foreground">{tip}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {ctrl.cloud && (offline || unconfirmed) ? <Button size="sm" onClick={ctrl.openDevices}>连接执行电脑</Button>
          : signedOut || ctrl.googleState === "unknown" ? <Button size="sm" variant="outline" onClick={() => void ctrl.openGoogleLogin()}>{signedOut ? "登录 Google" : "Google 登录未检查"}</Button> : null}
        {modelMissing && <Button size="sm" variant="outline" onClick={ctrl.openModelConfig}>配置模型</Button>}
        {onPlan && !ctrl.cloud && <Button size="sm" variant="outline" onClick={onPlan}>设置每日自动发</Button>}
        {onPublish && <Button size="sm" variant={prepared ? "default" : "outline"} onClick={onPublish}>准备首次发布</Button>}
      </div>
    </section>
  );
}
