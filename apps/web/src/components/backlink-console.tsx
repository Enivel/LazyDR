"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Globe, LogOut, Settings } from "lucide-react";
import { LazyDrLogo } from "@/components/lazydr-brand";
import { isCloudSaasMode, saasFetch, type Meta, type ProjectWithCounts } from "@/components/linkbuilder/api";
import { useTenantLiveChannel } from "@/components/linkbuilder/live-channel";
import { ArticlesHub } from "@/components/linkbuilder/articles-view";
import { BlacklistDialog } from "@/components/linkbuilder/blacklist-dialog";
import { useResource } from "@/components/linkbuilder/common";
import { PublishDialog } from "@/components/linkbuilder/create-batch";
import { WorkspaceNav } from "@/components/workspace-nav";
import { RunnerGlobalBanners, RunnerStatusPill, useRunnerController } from "@/components/linkbuilder/global-bar";
import { QueuedJobDialog } from "@/components/linkbuilder/queued-job-dialog";
import { LibraryManager } from "@/components/linkbuilder/library";
import { GlobalProjectSwitcher } from "@/components/linkbuilder/project-overview";
import { ProjectDialog } from "@/components/linkbuilder/projects";
import { SettingsView } from "@/components/linkbuilder/settings-view";
import { SiteDialog } from "@/components/linkbuilder/site-dialog";
import { DailyStatsView } from "@/components/linkbuilder/stats-view";
import { firstPublishProject, LaunchGuide } from "@/components/linkbuilder/launch-guide";
import { LinkWorkbench, type PublishPreset } from "@/components/linkbuilder/workbench";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { PUBLISH_TABS, readWorkspaceRoute, writeWorkspaceRoute, type SectionId, type WorkbenchTab, type WorkspaceRoute } from "@/lib/workspace-route";

const NAV_ITEMS: Array<{ id: Exclude<SectionId, "settings" | "articles">; label: string; compactLabel?: string }> = [
  { id: "dashboard", label: "概览" },
  { id: "publish", label: "项目与发布", compactLabel: "发布" },
  { id: "library", label: "外链库" },
];

type Route = WorkspaceRoute & { preset?: PublishPreset };

export function BacklinkConsole({ localAdmin }: { localAdmin: boolean }) {
  const [route, setRoute] = useState<Route>({ section: "dashboard", projectId: null, tab: "projects" });
  const { section, projectId: activeProjectId, tab } = route;
  const [version, setVersion] = useState(0);
  const [liveVersion, setLiveVersion] = useState(0);
  const jobsVersion = version + liveVersion;

  const [headerContextEl, setHeaderContextEl] = useState<HTMLDivElement | null>(null);
  const [headerActionsEl, setHeaderActionsEl] = useState<HTMLDivElement | null>(null);

  const [modal, setModal] = useState<"create-project" | "blacklist" | null>(null);
  const [clientsSummary, setClientsSummary] = useState<{ online: number; total: number } | null>(null);
  const [account, setAccount] = useState<{
    email: string;
    name?: string | null;
    avatarUrl?: string | null;
    role?: "admin" | "member";
    isAdmin?: boolean;
  } | null>(null);
  const [isAdmin, setIsAdmin] = useState(localAdmin);
  const [authResolved, setAuthResolved] = useState(localAdmin);
  const [signingOut, setSigningOut] = useState(false);
  const [quickPublishProject, setQuickPublishProject] = useState<ProjectWithCounts | null>(null);
  const [globalJobId, setGlobalJobId] = useState<string | null>(null);
  const [globalSiteHost, setGlobalSiteHost] = useState<string | null>(null);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    if (localAdmin) return;
    let active = true;
    saasFetch("/api/auth/me")
      .then(async (r) => {
        if (!r.ok) {
          if (active) setAuthResolved(true);
          return null;
        }
        return r.json();
      })
      .then(
        (
          j: {
            authenticated?: boolean;
            isAdmin?: boolean;
            tenant?: { email?: string; name?: string | null; avatarUrl?: string | null; role?: "admin" | "member" } | null;
          } | null,
        ) => {
          if (!active || !j) return;
          if (!j.authenticated || !j.tenant?.email) {
            setIsAdmin(false);
            setAuthResolved(true);
            return;
          }
          const resolvedAdmin = Boolean(j.isAdmin || j.tenant.role === "admin");
          setIsAdmin(resolvedAdmin);
          setAuthResolved(true);
          setAccount({
            email: j.tenant.email,
            name: j.tenant.name ?? null,
            avatarUrl: j.tenant.avatarUrl ?? null,
            role: resolvedAdmin ? "admin" : "member",
            isAdmin: resolvedAdmin,
          });
        },
      )
      .catch(() => {
        if (active) setAuthResolved(true);
      });
    return () => {
      active = false;
    };
  }, [localAdmin]);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await saasFetch("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.replace("/login");
    }
  };

  const ctrl = useRunnerController(jobsVersion, refresh, true, setGlobalJobId);
  // 云端模式下复用 TenantHubAgent 的 /ws/web 休眠推送：空连 $0 唤醒，任务/设备变化实时刷新
  useTenantLiveChannel(Boolean(account && isCloudSaasMode()), {
    onRefresh: () => setLiveVersion((n) => n + 1),
    onBackgroundHuman: ctrl.desktopNotify ? ctrl.refreshHealth : undefined,
    onBridgeStatus: (bridge) => {
      if (Array.isArray(bridge.clients)) {
        const online = bridge.clients.filter((c) => c.online !== false).length;
        setClientsSummary((prev) => ({
          online,
          total: Math.max(online, prev?.total ?? online),
        }));
      }
    },
  });

  // 切回浏览器标签页时做一次节流刷新（至少间隔 20 秒），弥补空闲不轮询期间的跨端变更
  useEffect(() => {
    if (!isCloudSaasMode()) return;
    let lastFocusRefresh = Date.now();
    const onVis = () => {
      if (document.visibilityState === "visible" && Date.now() - lastFocusRefresh >= 20_000) {
        lastFocusRefresh = Date.now();
        refresh();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refresh]);

  useEffect(() => {
    if (localAdmin) return;
    let active = true;
    const loadClients = () => {
      saasFetch("/api/bridge/clients")
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { clients?: Array<{ online?: boolean }>; onlineCount?: number } | null) => {
          if (!active || !j || !Array.isArray(j.clients)) return;
          setClientsSummary({
            online: typeof j.onlineCount === "number" ? j.onlineCount : j.clients.filter((c) => c.online).length,
            total: j.clients.length,
          });
        })
        .catch(() => undefined);
    };
    loadClients();
    // 云端模式不再每 8 秒轮询 /api/bridge/clients，改由 /ws/web 推送与弹窗交互触发更新
    if (isCloudSaasMode()) {
      return () => {
        active = false;
      };
    }
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") loadClients();
    }, 8000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [version, localAdmin]);
  const projectsRes = useResource<ProjectWithCounts[]>("projects", isCloudSaasMode() && section !== "publish" ? 0 : 15_000, jobsVersion);
  const metaRes = useResource<Meta>("meta", 0, version);

  const projectsList = projectsRes.data ?? [];
  const activeProject = activeProjectId ? projectsList.find((p) => p.id === activeProjectId) ?? null : null;
  const hasSetupGuide = (section === "publish" && tab === "projects" &&
    (Boolean(firstPublishProject(activeProject, projectsList)) || projectsRes.data?.length === 0)) ||
    (section === "dashboard" && projectsRes.data?.length === 0);
  const effectiveProjectId = activeProjectId && (!projectsRes.data || activeProject) ? activeProjectId : null;

  useEffect(() => {
    const applyFromUrl = () => {
      const url = new URL(window.location.href);
      const parsed = readWorkspaceRoute(url.searchParams);
      const state = window.history.state;
      // 旧看板链接原地迁移，后退时不会再经过一个重定向页面。
      if (parsed.section === "publish" && url.searchParams.get("tab") !== "publish") {
        writeWorkspaceRoute(url.searchParams, parsed);
        window.history.replaceState(state, "", url);
      }
      setRoute({ ...parsed, preset: state?.publishPreset ?? state?.dashboardPreset });
    };
    applyFromUrl();
    window.addEventListener("popstate", applyFromUrl);
    return () => window.removeEventListener("popstate", applyFromUrl);
  }, []);

  const navigate = (section: SectionId, options: Partial<Omit<Route, "section">> = {}) => {
    const next: Route = { section, projectId: effectiveProjectId, tab: "projects", ...options };
    const url = new URL(window.location.href);
    writeWorkspaceRoute(url.searchParams, next);
    // 日期、状态和待审分组只属于带入它们的历史记录。
    const state = next.preset ? { publishPreset: next.preset } : null;
    if (url.href !== window.location.href) window.history.pushState(state, "", url);
    else if (next.preset !== route.preset) window.history.replaceState(state, "", url);
    setRoute(next);
  };

  const openProject = (projectId: string | null, tab: WorkbenchTab = "projects", batchId?: string, preset?: PublishPreset) =>
    navigate("publish", { projectId, tab: tab === "results" && !projectId ? "feed" : tab, batchId, preset });
  const handleScopeChange = (projectId: string | null) => {
    if (projectId === effectiveProjectId) return;
    if (section === "publish") openProject(projectId, tab);
    else navigate(section, { projectId });
  };
  const openBatch = (projectId: string, batchId?: string) => openProject(projectId, "progress", batchId);
  const goAttention = () => {
    // 提醒来自全局，某个项目的失效页面不能遮住其他项目仍在等待的现场。
    openProject(null, "attention", undefined, { verification: Date.now() });
  };

  // 配置摘要仅在设置菜单内展示。
  const runner = ctrl.runner;
  const zombieSpaces = runner?.browser.spaces?.zombie ?? 0;
  const googleSignedOut = runner?.pausedKind === "google" || runner?.browser.googleSession === "signed_out";
  const settingsBadge: { text: string; tone: "default" | "destructive" | "amber" } | null = ctrl.health?.model.unrestricted
    ? { text: "无限制", tone: "destructive" }
    : googleSignedOut
      ? { text: "需登录", tone: "destructive" }
      : zombieSpaces > 0
        ? { text: `${zombieSpaces} 僵尸窗`, tone: "amber" }
        : runner?.channels
          ? { text: `${runner.channels.ego_fast.concurrency}+${runner.channels.ego_interactive.concurrency}`, tone: "default" }
          : null;

  const scopeAttention = activeProject ? (activeProject.attentionCount ?? 0) : ctrl.attentionCount;

  const projectScoped = section === "dashboard" || section === "publish" || section === "library";

  const renderAccountSettingsMenu = () => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={account ? `${account.name || account.email} · 系统设置与账号` : "系统设置与账号"}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900",
              section === "settings" && "bg-sky-50 text-sky-800",
            )}
          />
        }
      >
        {account ? (
          account.avatarUrl ? (
            <img
              src={account.avatarUrl}
              alt={account.name || account.email}
              className="size-6.5 shrink-0 rounded-full border border-[#c9eeff] object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-full bg-[#dff4ff] text-xs font-bold text-[#0b2545]">
              {(account.name || account.email).slice(0, 1).toUpperCase()}
            </span>
          )
        ) : null}
        <Settings className={cn("size-4 shrink-0", account && "max-lg:hidden")} />
        {!account && <span className="hidden sm:inline">设置</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-60">
        {account && (
          <>
            <div className="flex items-center gap-2.5 px-2.5 py-2">
              {account.avatarUrl ? (
                <img
                  src={account.avatarUrl}
                  alt={account.name || account.email}
                  className="size-8 shrink-0 rounded-full border border-[#c9eeff] object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[#dff4ff] text-xs font-bold text-[#0b2545]">
                  {(account.name || account.email).slice(0, 1).toUpperCase()}
                </span>
              )}
              <div className="min-w-0">
                {account.name && (
                  <div className="truncate text-xs font-semibold leading-tight text-[#0b0f17]">{account.name}</div>
                )}
                <div className="truncate font-mono text-[11px] leading-tight text-[#64748b]" title={account.email}>
                  {account.email}
                </div>
              </div>
            </div>
            <DropdownMenuSeparator />
          </>
        )}

        <DropdownMenuItem onClick={() => navigate("settings")}>
          <Settings className={cn("size-4", section === "settings" ? "text-[#0284c7]" : "text-[#64748b]")} />
          <span className="flex-1 font-medium">系统设置</span>
          {settingsBadge && (
            <span
              className={cn(
                "rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold leading-none tabular-nums",
                settingsBadge.tone === "destructive"
                  ? "bg-[#fef2f2] text-[#b91c1c]"
                  : settingsBadge.tone === "amber"
                    ? "bg-[#fffbeb] text-[#92400e]"
                    : "bg-[#f2f6fb] text-[#475569]",
              )}
            >
              {settingsBadge.text}
            </span>
          )}
        </DropdownMenuItem>

        <DropdownMenuItem
          onClick={() => {
            window.open("https://lazydr.com", "_blank", "noopener,noreferrer");
          }}
        >
          <Globe className="size-4 text-[#64748b]" />
          <span>访问 LazyDR 官网</span>
        </DropdownMenuItem>

        {account && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
            >
              <LogOut className="size-4" />
              <span>{signingOut ? "正在退出…" : "退出登录"}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <main data-local-admin={localAdmin || undefined} className="min-h-screen bg-[#f7fbff] text-foreground">
      <header className="relative z-20 border-b border-slate-200 bg-white md:sticky md:top-0">
        <div className="border-b border-slate-100">
          <div className="relative mx-auto flex h-12 max-w-[1360px] items-center gap-1.5 px-3 sm:gap-3 sm:px-6 md:h-14 lg:gap-5">
            <button
              type="button"
              aria-label="LazyDR 工作台首页"
              onClick={() => navigate("dashboard")}
              className="flex shrink-0 items-center gap-2 text-base font-bold tracking-tight text-slate-950 hover:opacity-85"
            >
              <LazyDrLogo className="size-6" />
              <span className="hidden sm:inline">LazyDR</span>
            </button>
            {localAdmin && (
              <span className="shrink-0 rounded-md bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-800" title="仅这台电脑可访问，无需登录">
                本地管理员
              </span>
            )}
            {projectScoped && (
              <div className="flex min-w-0 items-center gap-0.5 sm:border-l sm:border-slate-200 sm:pl-3 md:w-40 lg:w-48 lg:pl-4">
                {activeProject && (
                  <button
                    type="button" onClick={() => handleScopeChange(null)} title="返回全部项目" aria-label="返回全部项目"
                    className="hidden size-6 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-foreground min-[360px]:inline-flex sm:size-7"
                  >
                    <ArrowLeft className="size-4" />
                  </button>
                )}
                <GlobalProjectSwitcher
                  key={`${section}-${tab}-${activeProjectId}`}
                  projects={projectsList}
                  current={activeProject}
                  loading={!projectsRes.data && !projectsRes.error}
                  onSelect={handleScopeChange}
                  onCreate={() => setModal("create-project")}
                  onManage={() => openProject(null)}
                />
              </div>
            )}
            <WorkspaceNav
              primary
              label="主导航"
              items={NAV_ITEMS}
              current={section}
              onSelect={(id) => navigate(id)}
            />
            <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-3">
              <RunnerStatusPill ctrl={ctrl} clientsSummary={clientsSummary} onOpenJob={setGlobalJobId} />
              <span aria-hidden className="hidden h-4 w-px bg-slate-200 sm:block" />
              {renderAccountSettingsMenu()}
            </div>
          </div>
        </div>
        {section !== "dashboard" && (
          <div className="mx-auto flex min-h-12 max-w-[1360px] items-center gap-1.5 px-3 py-2 sm:gap-3 sm:px-6">
            {section === "publish" && (
              <WorkspaceNav
                label="项目与发布视图"
                items={PUBLISH_TABS}
                current={tab === "results" ? "feed" : tab}
                onSelect={(next) => openProject(effectiveProjectId, next)}
              />
            )}
            {section === "settings" && <h1 className="text-sm font-semibold">系统设置</h1>}
            {section === "articles" && <h1 className="text-sm font-semibold">文章阵地</h1>}
            <div
              ref={setHeaderContextEl}
              className="flex min-w-0 items-center empty:hidden"
            />
            <div ref={setHeaderActionsEl} className="ml-auto flex shrink-0 items-center gap-1 empty:hidden sm:gap-2" />
          </div>
        )}
      </header>

      <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-3 px-3 py-3 sm:gap-4 sm:px-6 sm:py-4">
        <RunnerGlobalBanners ctrl={ctrl} onGoAttention={goAttention}
          hideDeviceNotice={hasSetupGuide}
        />

        {section === "dashboard" && projectsRes.data?.length === 0 && (
          <LaunchGuide ctrl={ctrl} onCreate={() => setModal("create-project")} />
        )}
        {section === "dashboard" && projectsRes.data?.length !== 0 && (
          <DailyStatsView
            mode={effectiveProjectId ? "project" : "global"}
            projectId={effectiveProjectId}
            projectName={activeProject?.name ?? null}
            attentionCount={scopeAttention}
            projects={activeProject ? [activeProject] : projectsList}
            version={jobsVersion}
            singleHeader
            onOpenProjects={() => openProject(effectiveProjectId)}
            onOpenProgress={() => openProject(effectiveProjectId ?? (projectsList.length === 1 ? projectsList[0].id : null), "progress")}
            onOpenFeed={(filter) => openProject(effectiveProjectId, "feed", undefined, { feed: { ...filter, seq: 1 } })}
            onOpenPendingTracker={(track) => openProject(effectiveProjectId, "pending", undefined, { track })}
            onOpenAttention={() => openProject(effectiveProjectId, "attention")}
            onOpenJob={setGlobalJobId}
            onSelectProject={handleScopeChange}
            onCreateProject={() => setModal("create-project")}
            onQuickPublish={activeProject || projectsList.length === 1 ? () => setQuickPublishProject(activeProject ?? projectsList[0]) : undefined}
            onNotify={(message) => ctrl.setNotice(message)}
          />
        )}

        {section === "publish" && (
          <LinkWorkbench
            embedded
            singleHeader
            isAdmin={isAdmin}
            externalVersion={jobsVersion}
            sharedMeta={metaRes}
            externalRunner={ctrl}
            controlledProjectId={effectiveProjectId}
            sharedProjects={projectsRes}
            onProjectIdChange={openProject}
            projectView={route}
            headerActionsSlot={headerActionsEl}
            onOpenLibrary={() => navigate("library")}
            onOpenGlobalStats={(projectId) =>
              navigate("dashboard", { projectId: projectId ?? null })
            }
            onChanged={refresh}
          />
        )}

        {section === "library" &&
          (authResolved ? (
            <LibraryManager
              singleHeader
              isAdmin={isAdmin}
              externalVersion={version}
              runnerPaused={Boolean(ctrl.runner && !ctrl.runner.enabled)}
              activeProject={activeProject}
              activeProjectId={effectiveProjectId}
              onPublished={openBatch}
              headerContextSlot={headerContextEl}
              headerActionsSlot={headerActionsEl}
              onOpenBlacklist={() => setModal("blacklist")}
              onNotify={(message) => ctrl.setNotice(message)}
              onChanged={refresh}
            />
          ) : (
            <div className="ws-surface rounded-2xl p-10 text-center text-xs text-muted-foreground">
              正在验证权限与加载外链库…
            </div>
          ))}

        {section === "settings" && (
          <SettingsView
            ctrl={ctrl}
            version={version}
            onChanged={refresh}
            onOpenJob={setGlobalJobId}
            onNavigateFeature={(target) => {
              if (target === "monitor") openProject(effectiveProjectId, "pending");
              else navigate("library");
            }}
          />
        )}

        {section === "articles" && (
          <ArticlesHub
            externalVersion={version}
            runnerPaused={Boolean(ctrl.runner && !ctrl.runner.enabled)}
            onNotify={(message) => ctrl.setNotice(message)}
            onChanged={refresh}
          />
        )}
      </div>

      {modal === "create-project" && (
        <ProjectDialog
          project={null}
          onClose={() => setModal(null)}
          onSaved={(saved) => {
            setModal(null);
            if (saved) {
              openProject(saved.id);
              ctrl.setNotice(`已创建项目「${saved.name}」，可以准备首次发布了。`);
            }
            refresh();
          }}
        />
      )}

      {modal === "blacklist" && <BlacklistDialog onClose={() => setModal(null)} onChanged={refresh} />}

      {quickPublishProject && (
        <PublishDialog
          project={quickPublishProject}
          meta={metaRes.data}
          runnerPaused={Boolean(ctrl.runner && !ctrl.runner.enabled)}
          onClose={() => setQuickPublishProject(null)}
          onCreated={(message, projectId, batchId) => {
            setQuickPublishProject(null);
            openBatch(projectId, batchId);
            ctrl.setNotice(message);
            refresh();
          }}
        />
      )}

      {globalJobId && (
        <QueuedJobDialog
          key={globalJobId}
          id={globalJobId}
          waiting={ctrl.waitingCount > 0}
          onSelect={setGlobalJobId}
          onNotify={ctrl.setNotice}
          meta={metaRes.data}
          onClose={() => setGlobalJobId(null)}
          onChanged={refresh}
          onOpenSite={(host) => {
            setGlobalJobId(null);
            setGlobalSiteHost(host);
          }}
        />
      )}

      {globalSiteHost && (
        <SiteDialog
          host={globalSiteHost}
          meta={metaRes.data}
          isAdmin={isAdmin}
          onClose={() => setGlobalSiteHost(null)}
          onChanged={refresh}
          onOpenJob={(id) => {
            setGlobalSiteHost(null);
            setGlobalJobId(id);
          }}
          onCreateBatch={() => setGlobalSiteHost(null)}
        />
      )}
    </main>
  );
}
