import { redirect } from "next/navigation";
import { readWorkspaceRoute, writeWorkspaceRoute } from "@/lib/workspace-route";

export const metadata = {
  title: "SEO 外链工作台 · LazyDR",
  description: "AI 自动探索站点、发布外链并核验。",
};

/** 旧入口沿用工作台的项目、子页和批次路由。 */
export default async function PublishPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const key of ["tab", "view", "project", "batch", "embedded"]) {
    const param = params[key];
    const value = Array.isArray(param) ? param[0] : param;
    if (value) query.set(key, value);
  }
  if (query.get("view") === "library") query.set("tab", "library");
  else if (!query.has("tab")) query.set("tab", "publish");
  writeWorkspaceRoute(query, readWorkspaceRoute(query));
  redirect(query.size ? `/?${query.toString()}` : "/");
}
