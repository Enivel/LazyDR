"use client";

import { useState } from "react";
import { Compass, Plus, Search, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { attributeLabels, query, shortDate, type Meta, type Site, type SitesPage, type Stats } from "./api";
import { CatalogBlurMask } from "./catalog-blur-mask";
import { ErrorNotice, ExternalLink, MultiFilter, Pager, StatusBadge, useDebounced, useResource } from "./common";

export function attributeChips(site: Pick<Site, "attributes">) {
  return Object.entries(site.attributes)
    .map(([key, value]) => attributeLabels[key]?.(value))
    .filter((label): label is string => Boolean(label));
}

const SEGMENTS = [
  { value: "", label: "全部" },
  { value: "workable", label: "可发送" },
  { value: "unexplored", label: "未探索" },
  { value: "blocked", label: "无法发送" },
  { value: "unsupported", label: "不支持" },
] as const;

export function SitesPanel({
  project,
  meta,
  stats,
  version,
  isAdmin = true,
  onOpenSite,
  onPublish,
  onExplore,
  onAddSite,
}: {
  project: { id: string; name: string } | null;
  meta: Meta | null;
  stats: Stats | null;
  version: number;
  isAdmin?: boolean;
  onOpenSite: (host: string) => void;
  onPublish: (hosts: string[]) => void;
  onExplore: (hosts: string[]) => void;
  onAddSite: () => void;
}) {
  const [segment, setSegment] = useState("");
  const [searchText, setSearchText] = useState("");
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [blockCodes, setBlockCodes] = useState<string[]>([]);
  const [guidance, setGuidance] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const search = useDebounced(searchText);
  const searchTooShort = !isAdmin && search.trim().length === 1;
  const sites = useResource<SitesPage>(
    `sites?${query({ page, pageSize: 25, search: searchTooShort ? "" : search, status: segment || undefined, linkType: linkTypes, blockCode: blockCodes, guidance })}`,
    isAdmin ? 10000 : 0,
    version,
  );
  const reset = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setPage(1);
  };
  const records = sites.data?.records ?? [];
  const toggle = (host: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(host);
      else next.delete(host);
      return next;
    });
  const segmentCount = (value: string) => (value ? stats?.sites[value] ?? 0 : stats?.siteTotal ?? 0);

  return (
    <section className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-center gap-1 border-b px-3 pt-3">
        {SEGMENTS.map((item) => (
          <button
            key={item.value}
            type="button"
            onClick={() => { reset(setSegment)(item.value); setBlockCodes([]); }}
            className={cn("rounded-t-md border-b-2 px-3 py-2 text-sm", segment === item.value ? "border-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}
          >
            {item.label} <span className="text-xs text-muted-foreground">{segmentCount(item.value)}</span>
          </button>
        ))}
        {isAdmin && (
          <Button variant="ghost" size="sm" className="ml-auto mb-1" onClick={onAddSite}>
            <Plus data-icon="inline-start" />
            添加站点
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 p-3">
        <div className="relative w-full sm:w-60">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
          <Input className="pl-8" placeholder="搜索域名或标题" value={searchText} onChange={(e) => reset(setSearchText)(e.target.value)} />
        </div>
        <MultiFilter label="外链类型" values={linkTypes} onChange={reset(setLinkTypes)} options={[...(meta?.linkTypes ?? []).map((value) => ({ value, label: value })), { value: "__none", label: "未判定" }]} />
        {segment === "blocked" && (
          <MultiFilter label="原因" values={blockCodes} onChange={reset(setBlockCodes)} options={Object.entries(meta?.blockCodes ?? {}).map(([value, label]) => ({ value, label }))} />
        )}
        <MultiFilter label="人工指导" values={guidance} onChange={reset(setGuidance)} options={[{ value: "yes", label: "有人工指导" }, { value: "no", label: "无人工指导" }]} />
        {selected.size > 0 && (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">已选 {selected.size} 个</span>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              清空
            </Button>
            {isAdmin && (
              <Button size="sm" variant="outline" onClick={() => onExplore([...selected])}>
                <Compass data-icon="inline-start" />
                探索
              </Button>
            )}
            <Button size="sm" disabled={!project} onClick={() => onPublish([...selected])}>
              <Send data-icon="inline-start" />
              为 {project?.name ?? "项目"} 发布
            </Button>
          </div>
        )}
      </div>

      <div className="px-3">
        <ErrorNotice message={sites.error} />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-10 pl-4">
              <Checkbox
                aria-label="选择本页"
                checked={records.length > 0 && records.every((site) => selected.has(site.sourceHost))}
                onCheckedChange={(checked) => records.forEach((site) => toggle(site.sourceHost, Boolean(checked)))}
              />
            </TableHead>
            <TableHead>站点</TableHead>
            <TableHead>外链类型</TableHead>
            <TableHead>状态</TableHead>
            <TableHead>{project ? `${project.name} 在此站` : "已发项目"}</TableHead>
            <TableHead className="text-right">更新</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((site) => {
            const mine = project ? site.postedProjects.find((posted) => posted.projectId === project.id) : null;
            return (
              <TableRow key={site.sourceHost} className="cursor-pointer" onClick={() => onOpenSite(site.sourceHost)}>
                <TableCell className="pl-4" onClick={(e) => e.stopPropagation()}>
                  <Checkbox aria-label={`选择 ${site.sourceHost}`} checked={selected.has(site.sourceHost)} onCheckedChange={(checked) => toggle(site.sourceHost, Boolean(checked))} />
                </TableCell>
                <TableCell className="max-w-64">
                  <ExternalLink url={site.entryUrl}>{site.sourceHost}</ExternalLink>
                  {site.hasGuidance && (
                    <Badge variant="secondary" className="ml-2">
                      人工指导
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-sm">{site.linkType ?? <span className="text-muted-foreground">—</span>}</TableCell>
                <TableCell className="max-w-72">
                  <StatusBadge kind="site" status={site.status} />
                  {site.blockCode && <p className="mt-1 truncate text-xs text-muted-foreground">{meta?.blockCodes[site.blockCode] ?? site.blockCode}</p>}
                </TableCell>
                <TableCell onClick={(e) => e.stopPropagation()}>
                  {project ? (
                    mine ? (
                      <ExternalLink url={mine.resultUrl}>
                        <StatusBadge status={mine.status} />
                      </ExternalLink>
                    ) : (
                      <span className="text-xs text-muted-foreground">未发</span>
                    )
                  ) : (
                    <span className="text-xs text-muted-foreground">{site.postedProjects.map((posted) => posted.name).join("、") || "—"}</span>
                  )}
                </TableCell>
                <TableCell className="text-right text-xs text-muted-foreground">{shortDate(site.lastJobAt ?? site.exploredAt ?? site.updatedAt)}</TableCell>
              </TableRow>
            );
          })}
          {sites.data && !records.length && !(sites.data.restricted && page > (sites.data.maxVisiblePages ?? 3)) && (
            <TableRow>
              <TableCell colSpan={6} className="py-12 text-center text-muted-foreground">
                没有符合条件的站点
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {sites.data?.restricted &&
        page >= (sites.data.maxVisiblePages ?? 3) &&
        ((sites.data.hiddenCount ?? 0) > 0 || page > (sites.data.maxVisiblePages ?? 3)) && (
          <CatalogBlurMask
            hiddenCount={sites.data.hiddenCount ?? 0}
            maxVisiblePages={sites.data.maxVisiblePages ?? 3}
            maxVisibleItems={sites.data.maxVisibleItems ?? 75}
            total={sites.data.total}
            overLimitPage={page > (sites.data.maxVisiblePages ?? 3)}
            onBackToLastPage={() => setPage(sites.data?.maxVisiblePages ?? 3)}
          />
        )}
      {sites.data && <Pager data={sites.data} onChange={setPage} />}
    </section>
  );
}
