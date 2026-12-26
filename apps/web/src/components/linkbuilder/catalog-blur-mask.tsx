"use client";

import { Lock, Send } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * 合成脱敏占位行：
 * - 严禁依赖或渲染任何真实隐藏站点数据（后端已截断，网络与 DOM 中均不存在真实隐藏域名）；
 * - 仅用于第 3 页末尾承接模糊遮罩视觉效果，向普通用户清晰传达剩余外链资产已隐藏保护。
 */
const SYNTHETIC_ROWS = [
  { host: "directory-***.com", title: "Curated SaaS & Startup Directory", type: "目录站", as: "68", traffic: "142K", rel: "dofollow" },
  { host: "launch-***.io", title: "Product Launch & Maker Showcase", type: "产品提交", as: "61", traffic: "89K", rel: "dofollow" },
  { host: "aitools-***.org", title: "AI Tools & Software Index", type: "工具导航", as: "54", traffic: "63K", rel: "dofollow" },
  { host: "community-***.net", title: "Indie Builders & Dev Forum", type: "论坛", as: "49", traffic: "41K", rel: "ugc" },
  { host: "profile-***.co", title: "Public Creator Profile Hub", type: "个人资料", as: "44", traffic: "28K", rel: "dofollow" },
] as const;

export function CatalogBlurMask({
  hiddenCount,
  maxVisiblePages = 3,
  maxVisibleItems = 75,
  total,
  overLimitPage = false,
  onBackToLastPage,
  onAutoPublish,
}: {
  hiddenCount: number;
  maxVisiblePages?: number;
  maxVisibleItems?: number;
  total: number;
  overLimitPage?: boolean;
  onBackToLastPage?: () => void;
  onAutoPublish?: () => void;
}) {
  const displayHidden = Math.max(hiddenCount, Math.max(0, total - maxVisibleItems));
  if (displayHidden <= 0 && !overLimitPage) return null;

  return (
    <div className="relative overflow-hidden border-t border-[#e2e8f0] bg-white dark:bg-card">
      {/* 合成占位骨架行：施加高斯模糊 + 禁止选择与交互 */}
      <div aria-hidden="true" className="pointer-events-none select-none divide-y divide-[#eef3f8] blur-[5px] opacity-75">
        {SYNTHETIC_ROWS.map((row) => (
          <div key={row.host} className="grid grid-cols-12 items-center gap-3 px-4 py-3 text-sm">
            <div className="col-span-4 min-w-0">
              <div className="truncate font-medium text-[#0b2545]">{row.host}</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">{row.title}</div>
            </div>
            <div className="col-span-2">
              <span className="inline-flex rounded-full bg-[#ecfdf5] px-2 py-0.5 text-xs font-medium text-[#065f46]">
                可发送
              </span>
            </div>
            <div className="col-span-2 text-xs text-foreground">{row.type}</div>
            <div className="col-span-1 text-right text-xs font-semibold tabular-nums text-emerald-600">{row.as}</div>
            <div className="col-span-1 text-right text-xs tabular-nums text-muted-foreground">{row.traffic}</div>
            <div className="col-span-2 text-right text-xs text-muted-foreground">{row.rel}</div>
          </div>
        ))}
      </div>

      {/* 渐进磨砂白雾遮罩层 */}
      <div className="absolute inset-0 bg-gradient-to-b from-white/50 via-white/88 to-white/98 backdrop-blur-[2px] dark:from-card/50 dark:via-card/90 dark:to-card/98" />

      {/* 居中毛玻璃提示卡片 */}
      <div className="absolute inset-0 flex items-center justify-center px-4 py-6">
        <div className="flex max-w-lg flex-col items-center rounded-2xl border border-[#cde6f7] bg-white/95 px-6 py-5 text-center shadow-[0_10px_32px_rgba(11,37,69,0.08)] backdrop-blur-md dark:border-border dark:bg-card/95">
          <div className="flex size-10 items-center justify-center rounded-full border border-[#c9eeff] bg-[#eef9ff] text-[#0284c7]">
            <Lock className="size-4.5" />
          </div>
          <h3 className="mt-3 text-[15px] font-semibold text-[#0b0f17] dark:text-foreground">
            {displayHidden > 0
              ? `还有 ${displayHidden.toLocaleString()} 个外链站点已隐藏保护`
              : `已达到前 ${maxVisiblePages} 页预览上限`}
          </h3>
          <p className="mt-1.5 text-xs leading-relaxed text-[#475569] dark:text-muted-foreground">
            外链库属于平台核心资产，每次检索最多预览前 {maxVisiblePages} 页（{maxVisibleItems} 个站点）。
            剩余隐藏站点无需手动浏览，点击下方按钮即可由系统在自动发外链时为你智能匹配并完成发布。
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {onAutoPublish && (
              <Button size="sm" onClick={onAutoPublish}>
                <Send data-icon="inline-start" />
                按当前筛选自动发外链
              </Button>
            )}
            {overLimitPage && onBackToLastPage && (
              <Button size="sm" variant="outline" onClick={onBackToLastPage}>
                返回第 {maxVisiblePages} 页
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
