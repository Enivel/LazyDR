"use client";

import { useId, useState } from "react";
import { ArrowRight, ChevronRight, Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { query, type DailyPublishPoint, type DailyPublishStats } from "./api";
import { ErrorNotice, useResource } from "./common";
import type { FeedFilterPreset } from "./project-views";

type Day = Pick<DailyPublishPoint, "date" | "live" | "dofollow" | "verified">;
type ProjectStats = {
  daily: Day[];
  verifiedSince?: string;
  summary: Pick<DailyPublishStats["summary"], "pendingTotal" | "pendingRechecking" | "pendingStale" | "pendingSubmitted" | "pendingUncertain">;
};

function LiveTrend({ daily, highlightVerified, onSelect }: {
  daily: Day[];
  highlightVerified: boolean;
  onSelect: (date: string) => void;
}) {
  const gradient = useId();
  const [active, setActive] = useState<number | null>(null);
  const step = Math.max(1, Math.ceil(Math.max(...daily.map(d => Math.max(d.live, d.verified ?? 0))) / 3));
  const max = step * 3;
  const x = (index: number) => ((index + 0.5) / daily.length) * 100;
  const y = (value: number) => 100 - value / max * 100;
  const points = (metric: "live" | "dofollow") => daily.map((d, i) => `${x(i)},${y(d[metric])}`).join(" ");
  const live = points("live");
  // 历史日期缺少变更记录时断开线段，保留真正的零值。
  const verified = daily.map((d, i) => d.verified == null ? "" :
    `${daily[i - 1]?.verified == null ? "M" : "L"}${x(i)},${y(d.verified)}`).join(" ");
  const labelEvery = Math.ceil(daily.length / 7);
  const selected = active == null ? null : daily[active];

  return (
    <div className={cn("@container relative mb-6 ml-7 h-32 text-[11px] text-slate-500 tabular-nums", highlightVerified ? "mt-7" : "mt-5")}
      onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
      {[0, 1, 2, 3].map(n => (
        <div key={n} aria-hidden className="absolute w-full border-t border-dashed border-slate-200" style={{ top: `${y(n * step)}%` }}>
          <span className="absolute right-full -translate-y-1/2 pr-2">{n * step}</span>
        </div>
      ))}
      <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#0284c7" stopOpacity=".19" />
            <stop offset="1" stopColor="#0284c7" stopOpacity=".015" />
          </linearGradient>
        </defs>
        <g opacity={highlightVerified ? 0.2 : 1}>
          <polygon points={`${x(0)},100 ${live} ${x(daily.length - 1)},100`} fill={`url(#${gradient})`} />
          <polyline points={live} fill="none" vectorEffect="non-scaling-stroke" stroke="#0284c7" strokeWidth="2.5" strokeLinejoin="round" />
          <polyline points={points("dofollow")} fill="none" vectorEffect="non-scaling-stroke" stroke="#059669" strokeWidth="2" strokeLinejoin="round" strokeDasharray="5 3" />
        </g>
        <path d={verified} fill="none" vectorEffect="non-scaling-stroke" stroke="#7c3aed" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round"
          strokeDasharray={highlightVerified ? undefined : "0.5 5"} />
      </svg>
      <div role="group" aria-label="每日新增上线与核实，左右方向键切换日期，回车打开上线明细" className="absolute inset-0 flex">
        {daily.map((day, i) => (
          <button key={day.date} type="button" className="relative flex-1 cursor-pointer rounded-sm focus-visible:outline-sky-600"
            tabIndex={(active ?? daily.length - 1) === i ? 0 : -1}
            aria-label={`${day.date} 上线 ${day.live} 条，其中 dofollow ${day.dofollow} 条，${day.verified == null ? "暂无核实数据" : `已核实 ${day.verified} 条`}，查看上线明细`}
            onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)}
            onKeyDown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const button = event.key === "ArrowLeft" ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
              if (button instanceof HTMLButtonElement) button.focus();
            }}
            onClick={() => onSelect(day.date)}>
            {active === i && <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-sky-400" />}
            {!highlightVerified && (daily.length <= 14 || active === i) && (
              <span aria-hidden className="absolute left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-sky-600 bg-white"
                style={{ top: `${y(day.live)}%` }} />
            )}
            {day.verified != null && (highlightVerified || daily.length <= 14 || active === i || daily[i - 1]?.verified == null) && (
              <span aria-hidden className={cn("absolute left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-violet-600",
                highlightVerified ? "size-1.5 ring-1 ring-white" : "size-1")}
                style={{ top: `${y(day.verified)}%` }} />
            )}
            {highlightVerified && day.verified != null && (
              <span aria-hidden className={cn("absolute left-1/2 -mt-1.5 -translate-x-1/2 -translate-y-full rounded bg-white/90 px-0.5 font-semibold text-violet-700",
                (daily.length - i - 1) % labelEvery !== 0 && (daily.length <= 14 ? "hidden @min-[390px]:block" : "hidden @min-[780px]:block"))}
                style={{ top: `${y(day.verified)}%` }}>{day.verified}</span>
            )}
            {(daily.length - i - 1) % labelEvery === 0 && (
              <span aria-hidden className="absolute top-full left-1/2 mt-2 -translate-x-1/2 whitespace-nowrap">
                {day.date.slice(5).replace("-", "/")}
              </span>
            )}
          </button>
        ))}
      </div>
      {selected && active != null && (
        <div aria-hidden className={cn("pointer-events-none absolute top-0 rounded-lg bg-slate-900 px-3 py-2 text-xs text-white shadow-md",
          active >= daily.length / 2 ? "left-0" : "right-0")}>
          {selected.date}<br />上线 {selected.live} · dofollow {selected.dofollow}<br />
          <span className="text-violet-200">已核实 {selected.verified ?? "暂无数据"}</span>
        </div>
      )}
    </div>
  );
}

export function ProjectInsights({ projectId, version, onOpenFeed, onTrack }: {
  projectId: string;
  version: number;
  onOpenFeed: (filter: Omit<FeedFilterPreset, "seq">) => void;
  onTrack: (mode: "submitted" | "uncertain") => void;
}) {
  const [days, setDays] = useState(7);
  const [highlightVerified, setHighlightVerified] = useState(false);
  // 一次获取 30 天的项目聚合。切换时间仅影响左侧趋势，右侧为当前待审存量。
  const stats = useResource<ProjectStats>(
    `stats/daily?${query({ days: 30, projectId, tzOffsetMinutes: new Date().getTimezoneOffset() })}`, 30_000, version,
  );
  const daily = stats.data?.daily.slice(-days) ?? [];
  const summary = stats.data?.summary;
  const live = daily.reduce((n, day) => n + day.live, 0);
  const dofollow = daily.reduce((n, day) => n + day.dofollow, 0);
  const verified = daily.some(day => day.verified != null)
    ? daily.reduce((n, day) => n + (day.verified ?? 0), 0) : null;
  const verifiedSince = stats.data?.verifiedSince && daily.length && Date.parse(stats.data.verifiedSince) > Date.parse(`${daily[0].date}T00:00:00`)
    ? new Date(stats.data.verifiedSince).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;
  const range = { dateFrom: daily[0]?.date, dateTo: daily.at(-1)?.date, statuses: ["live"] };
  const pendingSubmitted = summary ? (summary.pendingSubmitted ?? (summary.pendingRechecking + summary.pendingStale)) : 0;
  const pendingUncertain = summary ? (summary.pendingUncertain ?? 0) : 0;
  const submittedShare = summary?.pendingTotal ? pendingSubmitted / summary.pendingTotal * 100 : 0;

  if (stats.error && !stats.data) return <ErrorNotice message={stats.error} />;

  return (
    <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1.6fr)_minmax(20rem,1fr)]">
      {stats.error && <div className="md:col-span-2"><ErrorNotice message={stats.error} /></div>}
      <section className="ws-surface min-w-0 rounded-2xl p-4 sm:p-5" aria-label="上线与核实趋势">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">上线与核实趋势</h2>
          <div role="group" aria-label="趋势时间范围" className="inline-flex gap-0.5 rounded-lg bg-slate-100 p-0.5">
            {[7, 14, 30].map(n => (
              <button type="button" key={n} aria-pressed={days === n} onClick={() => setDays(n)}
                className="rounded-md px-2 py-1 text-xs text-slate-500 hover:text-sky-700 aria-pressed:bg-white aria-pressed:font-medium aria-pressed:text-slate-900 aria-pressed:shadow-xs">
                {n} 天
              </button>
            ))}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums sm:gap-x-4 max-[380px]:text-[11px] max-[380px]:[&>button]:gap-1 max-[380px]:[&_b]:text-sm">
          <button type="button" disabled={!daily.length} className="inline-flex items-center gap-1.5 hover:underline"
            title="查看区间内全部上线明细" onClick={() => onOpenFeed(range)}>
            <span className="w-4 border-t-2 border-sky-600" />已上线 <b className="text-base font-semibold text-slate-900">{daily.length ? live : "—"}</b>
          </button>
          <button type="button" disabled={!daily.length} className="inline-flex items-center gap-1.5 hover:underline"
            title="查看区间内已上线的 dofollow 外链" onClick={() => onOpenFeed({ ...range, linkRels: ["dofollow"] })}>
            <span className="w-4 border-t-2 border-dashed border-emerald-600" /><span><span className="hidden sm:inline">其中 </span>dofollow</span> <b className="text-base font-semibold text-slate-900">{daily.length ? dofollow : "—"}</b>
          </button>
          <button type="button" aria-expanded={highlightVerified} title={highlightVerified ? "恢复对比显示" : "突出显示已核实数量和统计口径"}
            className="inline-flex items-center gap-1.5 hover:text-violet-700 aria-expanded:text-violet-700" onClick={() => setHighlightVerified(!highlightVerified)}>
            <span className={cn("w-4 border-violet-600", highlightVerified ? "border-t-2" : "border-t-[3px] border-dotted")} />已核实
            <b className="text-base font-semibold text-slate-900">{verified ?? "—"}</b><Info className="size-3.5" />
          </button>
        </div>
        {highlightVerified && (
          <p className="mt-1 text-xs leading-5 text-slate-600">当天从待审或待核实转为已上线的任务，每条每天只计一次。</p>
        )}
        {verifiedSince && <p className="mt-1 text-xs text-slate-500">已核实从 {verifiedSince} 起记录</p>}
        {live > 0 || (verified ?? 0) > 0 ? (
          <LiveTrend key={days} daily={daily} highlightVerified={highlightVerified} onSelect={date => onOpenFeed({ statuses: ["live"], dateFrom: date, dateTo: date })} />
        ) : (
          <p className="flex h-40 items-center justify-center text-xs text-slate-500">
            {stats.data ? `近 ${days} 天还没有新增上线或核实记录` : "正在加载趋势…"}
          </p>
        )}
      </section>
      <section className="ws-surface flex min-w-0 flex-col rounded-2xl p-4 sm:p-5" aria-label="待审与待核实构成">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">待审与待核实</h2>
          <span className="text-xs text-slate-500">当前待跟踪存量</span>
        </div>
        {summary?.pendingTotal ? (
          <>
            <div className="my-4 flex flex-1 items-center justify-center gap-3 tabular-nums sm:gap-5">
              <div className="relative grid size-28 shrink-0 place-items-center lg:size-32">
                <svg className="absolute inset-0 size-full -rotate-90" aria-hidden viewBox="0 0 100 100" fill="none" strokeWidth="11">
                  <circle cx="50" cy="50" r="42" stroke="#fbbf24" />
                  <circle cx="50" cy="50" r="42" stroke="#0ea5e9" pathLength="100" strokeDasharray={`${submittedShare} 100`} />
                </svg>
                <div className="text-center">
                  <strong className="block text-2xl font-semibold tracking-tight">{summary.pendingTotal}</strong>
                  <span className="text-xs text-slate-500">待跟踪</span>
                </div>
              </div>
              <div className="min-w-0 flex-1 divide-y divide-slate-100">
                {(["submitted", "uncertain"] as const).map(mode => (
                  <button type="button" key={mode} onClick={() => onTrack(mode)}
                    className="flex w-full items-center gap-1.5 rounded py-3 text-xs text-slate-600 hover:bg-slate-50 hover:text-sky-700">
                    <span className={cn("size-2 shrink-0 rounded-full", mode === "submitted" ? "bg-sky-500" : "bg-amber-400")} />
                    {mode === "submitted" ? "已提交待审" : "待核实"}
                    <b className="ml-auto text-sm font-semibold text-slate-900">{mode === "submitted" ? pendingSubmitted : pendingUncertain}</b>
                    <ChevronRight className="size-3.5 shrink-0 text-slate-400" />
                  </button>
                ))}
              </div>
            </div>
            {pendingUncertain > 0 ? (
              <button type="button" onClick={() => onTrack("uncertain")} className="flex items-center justify-between rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 hover:bg-amber-100">
                查看待核实的 {pendingUncertain} 条记录 <ArrowRight className="size-3.5" />
              </button>
            ) : (
              <button type="button" onClick={() => onTrack("submitted")} className="flex items-center justify-between rounded-lg bg-sky-50 px-3 py-2 text-xs font-medium text-sky-900 hover:bg-sky-100">
                追踪 {pendingSubmitted} 条已提交待审记录 <ArrowRight className="size-3.5" />
              </button>
            )}
          </>
        ) : <p className="flex min-h-36 flex-1 items-center justify-center text-xs text-slate-500">{summary ? "当前没有待跟踪的记录" : "正在加载待审统计…"}</p>}
      </section>
    </div>
  );
}
