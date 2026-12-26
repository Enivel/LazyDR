"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DEFAULT_PUBLISH_MIX, type PublishMixBucket, type PublishMixConfig } from "./api";

export const PUBLISH_MIX_META: Array<{
  key: PublishMixBucket;
  label: string;
  shortLabel: string;
  hint: string;
  barClass: string;
  dotClass: string;
}> = [
  {
    key: "directory",
    label: "目录站 / 产品发布",
    shortLabel: "目录",
    hint: "目录站收录、工具站介绍、资源页、公开提交表单",
    barClass: "bg-sky-500",
    dotClass: "bg-sky-500",
  },
  {
    key: "community",
    label: "论坛 / 专栏 / 社区",
    shortLabel: "社区",
    hint: "论坛帖子、博客正文、新闻条目等高价值内容外链",
    barClass: "bg-violet-500",
    dotClass: "bg-violet-500",
  },
  {
    key: "other",
    label: "资料页与未分类探索",
    shortLabel: "资料/探索",
    hint: "用户资料页及待探索的非评论新站（优先级高于评论）",
    barClass: "bg-emerald-500",
    dotClass: "bg-emerald-500",
  },
  {
    key: "comment",
    label: "博客评论 / 留言板（最低优先）",
    shortLabel: "评论",
    hint: "设为 0% 时仅在非评论站全用完后兜底；设 10%~20% 则每天少量混发",
    barClass: "bg-amber-400",
    dotClass: "bg-amber-400",
  },
];

export const PUBLISH_MIX_PRESETS: Array<{ label: string; mix: PublishMixConfig }> = [
  { label: "评论仅兜底 (0%)", mix: { directory: 60, community: 25, other: 15, comment: 0 } },
  { label: "默认均衡 (评论 10%)", mix: { directory: 55, community: 25, other: 10, comment: 10 } },
  { label: "少量混评 (评论 20%)", mix: { directory: 45, community: 25, other: 10, comment: 20 } },
  { label: "偏重目录 (目录 75%)", mix: { directory: 75, community: 15, other: 10, comment: 0 } },
];

const KEYS: PublishMixBucket[] = ["directory", "community", "other", "comment"];

/** 与后端 normalizePublishMix 保持一致的前端归一化（严格保留 0，按最大余数法汇总至 100）。 */
export function normalizePublishMixClient(raw: unknown): PublishMixConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PUBLISH_MIX };
  const obj = raw as Record<string, unknown>;
  const values: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  let sum = 0;
  for (const k of KEYS) {
    const n = Number(obj[k]);
    const clean = Number.isFinite(n) && n > 0 ? Math.min(1000, n) : 0;
    values[k] = clean;
    sum += clean;
  }
  if (sum <= 0) return { ...DEFAULT_PUBLISH_MIX };
  const exact: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  const out: PublishMixConfig = { directory: 0, community: 0, other: 0, comment: 0 };
  let floored = 0;
  for (const k of KEYS) {
    exact[k] = (values[k] / sum) * 100;
    out[k] = Math.floor(exact[k]);
    floored += out[k];
  }
  const remainders = KEYS.filter((k) => values[k] > 0).sort((a, b) => exact[b] - out[b] - (exact[a] - out[a]));
  for (let i = 0; i < 100 - floored && remainders.length > 0; i++) {
    out[remainders[i % remainders.length]] += 1;
  }
  return out;
}

/** 预览在 total 条配额下各桶预计分配条数（与后端 allocateMixQuotas 同口径）。 */
export function previewMixQuotas(total: number, mix: PublishMixConfig): Record<PublishMixBucket, number> {
  const cap = Math.max(0, Math.floor(total));
  const norm = normalizePublishMixClient(mix);
  const q: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  if (cap <= 0) return q;
  q.comment = norm.comment <= 0 ? 0 : norm.comment >= 100 ? cap : Math.floor((cap * norm.comment) / 100);
  const nonComment = cap - q.comment;
  if (nonComment <= 0) return q;
  const ncKeys: PublishMixBucket[] = ["directory", "community", "other"];
  const ncSum = ncKeys.reduce((a, k) => a + norm[k], 0);
  if (ncSum <= 0) {
    q.directory = nonComment;
    return q;
  }
  const exact: Record<string, number> = {};
  let floored = 0;
  for (const k of ncKeys) {
    exact[k] = (norm[k] / ncSum) * nonComment;
    q[k] = Math.floor(exact[k]);
    floored += q[k];
  }
  const remainders = ncKeys.filter((k) => norm[k] > 0).sort((a, b) => exact[b] - q[b] - (exact[a] - q[a]));
  for (let i = 0; i < nonComment - floored && remainders.length > 0; i++) {
    q[remainders[i % remainders.length]] += 1;
  }
  return q;
}

export function formatMixSummary(mix: PublishMixConfig): string {
  const norm = normalizePublishMixClient(mix);
  return `目录 ${norm.directory}% · 社区 ${norm.community}% · 资料/探索 ${norm.other}% · 评论 ${norm.comment === 0 ? "0%（仅兜底）" : `${norm.comment}%`}`;
}

/** 项目级外链类型配比编辑器：支持预设一键切换、滑块/数值微调、实时占比彩条与条数估算。 */
export function PublishMixEditor({
  value,
  onChange,
  sampleTotal,
  postedByBucket,
  compact = false,
}: {
  value: PublishMixConfig;
  onChange: (next: PublishMixConfig) => void;
  /** 用于实时显示“按 X 条估算”的数量 */
  sampleTotal?: number;
  /** 可选：展示当前轮次各桶已发数量 */
  postedByBucket?: Record<PublishMixBucket, number>;
  compact?: boolean;
}) {
  const rawSum = KEYS.reduce((a, k) => a + (Number.isFinite(value[k]) ? Math.max(0, value[k]) : 0), 0);
  const effective = normalizePublishMixClient(value);
  const quotas = sampleTotal && sampleTotal > 0 ? previewMixQuotas(sampleTotal, effective) : null;

  const setBucket = (key: PublishMixBucket, rawVal: number) => {
    const clean = Math.max(0, Math.min(100, Math.round(Number.isFinite(rawVal) ? rawVal : 0)));
    onChange({ ...value, [key]: clean });
  };

  return (
    <div className={cn("space-y-2.5 rounded-lg border p-3", compact && "bg-muted/20 p-2.5")}>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div>
          <p className="text-sm font-medium">外链类型配比（博客评论最低优先级）</p>
          <p className="text-[11px] text-muted-foreground">
            建任务/开启本轮定时计划时一次性读取；非评论站优先发出，评论仅按占比混入或在无非评论站时兜底。
          </p>
        </div>
        <div className="flex flex-wrap gap-1">
          {PUBLISH_MIX_PRESETS.map((preset) => {
            const active = KEYS.every((k) => effective[k] === preset.mix[k]) && rawSum === 100;
            return (
              <Button
                key={preset.label}
                type="button"
                size="sm"
                variant={active ? "secondary" : "ghost"}
                className="h-6 px-2 text-[11px]"
                onClick={() => onChange({ ...preset.mix })}
              >
                {preset.label}
              </Button>
            );
          })}
        </div>
      </div>

      {/* 占比可视化彩条 */}
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted" aria-label="配比比例条">
        {PUBLISH_MIX_META.map((item) =>
          effective[item.key] > 0 ? (
            <div
              key={item.key}
              className={cn("h-full transition-all", item.barClass)}
              style={{ width: `${effective[item.key]}%` }}
              title={`${item.label}：${effective[item.key]}%`}
            />
          ) : null,
        )}
      </div>

      {/* 4 桶精细配比滑块 + 数值输入 */}
      <div className="space-y-2">
        {PUBLISH_MIX_META.map((item) => (
          <div key={item.key} className="space-y-0.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className={cn("size-2 shrink-0 rounded-full", item.dotClass)} />
                <span className="font-medium text-foreground">{item.label}</span>
                {postedByBucket && quotas && (
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    （本轮 {postedByBucket[item.key]} / 约 {quotas[item.key]}）
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={100}
                  aria-label={`${item.label}占比`}
                  className="h-6 w-14 rounded border border-input bg-background px-1.5 text-right text-xs tabular-nums"
                  value={value[item.key]}
                  onChange={(e) => setBucket(item.key, Number(e.target.value))}
                />
                <span className="w-3 text-muted-foreground">%</span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                aria-label={`${item.label}滑块`}
                className="h-1.5 flex-1 cursor-pointer accent-primary"
                value={Math.min(100, value[item.key])}
                onChange={(e) => setBucket(item.key, Number(e.target.value))}
              />
              {!compact && <span className="hidden max-w-[230px] truncate text-[11px] text-muted-foreground sm:inline">{item.hint}</span>}
            </div>
          </div>
        ))}
      </div>

      {/* 底部总和与条数估算提示 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-[11px] text-muted-foreground">
        <span>
          {rawSum === 100 ? (
            <span className="text-emerald-700 dark:text-emerald-400">当前合计 100%</span>
          ) : rawSum === 0 ? (
            <span className="text-amber-600">全为 0，保存时将恢复默认均衡配比</span>
          ) : (
            <span>
              当前输入合计 {rawSum}%，保存时将按比例自动归一化为 100%（实际：{formatMixSummary(effective)}）
            </span>
          )}
        </span>
        {quotas && sampleTotal ? (
          <span className="tabular-nums text-foreground">
            按 {sampleTotal} 条估算：目录 {quotas.directory} · 社区 {quotas.community} · 资料/探索 {quotas.other} · 评论 {quotas.comment}
          </span>
        ) : null}
      </div>
    </div>
  );
}
