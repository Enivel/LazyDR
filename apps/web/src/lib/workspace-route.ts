export type SectionId = "dashboard" | "publish" | "library" | "settings" | "articles";

export const PUBLISH_TABS = [
  { id: "projects", label: "项目管理" },
  { id: "progress", label: "发布任务" },
  { id: "feed", label: "发布明细" },
  { id: "pending", label: "待审追踪" },
  { id: "attention", label: "待处理" },
] as const;

// results 是「发布明细」里的单项目外链成果筛选，保留原链接。
export type WorkbenchTab = (typeof PUBLISH_TABS)[number]["id"] | "results";
export type WorkspaceRoute = {
  section: SectionId;
  projectId: string | null;
  tab: WorkbenchTab;
  batchId?: string;
};

export function readWorkspaceRoute(params: URLSearchParams): WorkspaceRoute {
  const rawTab = params.get("tab");
  const view = params.get("view");
  const projectId = params.get("project")?.trim() || null;
  const previousDashboard = !rawTab || rawTab === "stats" || rawTab === "dashboard";
  const oldLink = previousDashboard && (view === "feed" || view === "attention" || view === "pending");
  const section = oldLink ? "publish" :
    rawTab === "publish" || rawTab === "library" || rawTab === "settings" || rawTab === "articles"
      ? rawTab : "dashboard";
  if (section !== "publish") return { section, projectId, tab: "projects" };

  const tab = PUBLISH_TABS.find(item => item.id === view)?.id ??
    (projectId && (!view || view === "results") ? "results" : view === "results" ? "feed" : "projects");
  const batchId = tab === "progress" ? params.get("batch")?.trim() || undefined : undefined;
  return { section, projectId, tab, batchId };
}

export function writeWorkspaceRoute(params: URLSearchParams, route: WorkspaceRoute) {
  const { section, projectId, tab, batchId } = route;
  if (section === "dashboard") params.delete("tab");
  else params.set("tab", section);
  if (projectId) params.set("project", projectId);
  else params.delete("project");
  if (section === "publish" && (tab !== "projects" || projectId)) params.set("view", tab);
  else params.delete("view");
  if (section === "publish" && tab === "progress" && batchId) params.set("batch", batchId);
  else params.delete("batch");
}
