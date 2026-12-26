"use client";

import { useState } from "react";
import { GitMerge, LoaderCircle, Pencil, Plus, Sparkles, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { TAG_DIMENSIONS } from "../../../../seo-agent/src/linkbuilder/tags";
import { send, shortDate, type BackfillEstimate, type BackfillState, type SiteTag, type Tag, type TagDimension, type TagsResponse } from "./api";
import { ErrorNotice, useResource } from "./common";
import { DetailsButton } from "./overflow-details";

export const dimensionLabel = (dimensions: TagsResponse["dimensions"] | undefined, key: string) => dimensions?.find((d) => d.key === key)?.label ?? key;

export function TagDetails({ host, tags, visible }: { host: string; tags: SiteTag[]; visible: number }) {
  return (
    <DetailsButton context={host} unit="标签" total={tags.length} visible={visible}>
      {() => (
        <dl className="space-y-2">
          {Array.from(new Set(tags.map((tag) => tag.dimension))).map((dimension) => (
            <div key={dimension} className="grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-1">
              <dt className="pt-0.5 text-muted-foreground">{TAG_DIMENSIONS.find((item) => item.key === dimension)?.label ?? "其他"}</dt>
              <dd className="flex flex-wrap gap-1.5 [&_[data-slot=badge]]:h-auto [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:whitespace-normal">
                {tags.filter((tag) => tag.dimension === dimension).map((tag) => <TagChip key={tag.id} tag={tag} />)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </DetailsButton>
  );
}

/** Small tag pill. AI tags are outlined, manual ones filled, so people can tell who decided. */
export function TagChip({ tag, onRemove }: { tag: Pick<SiteTag, "name" | "source" | "dimension" | "confidence">; onRemove?: () => void }) {
  return (
    <Badge variant={tag.source === "manual" ? "secondary" : "outline"} title={`${tag.source === "ai" ? "AI" : "人工"}${tag.confidence != null ? ` · 置信度 ${Math.round(tag.confidence * 100)}%` : ""}`}>
      {tag.name}
      {onRemove && (
        <button type="button" aria-label={`移除标签 ${tag.name}`} className="-mr-1 ml-1 rounded-full hover:bg-muted" onClick={(e) => { e.stopPropagation(); onRemove(); }}>
          <X className="size-3" />
        </button>
      )}
    </Badge>
  );
}

const selectClass = "h-8 rounded-md border border-input bg-background px-2 text-sm";

/** Tags of one site in the detail dialog: view, add (existing or new), remove, and ask the AI again. */
export function SiteTagEditor({ host, tags, onChanged }: { host: string; tags: SiteTag[]; onChanged: () => void }) {
  const dictionary = useResource<TagsResponse>("tags");
  const [dimension, setDimension] = useState<TagDimension>("site_type");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await task(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "操作失败"); } finally { setBusy(false); }
  };
  const suggestions = dictionary.data?.tags.filter((tag) => tag.dimension === dimension && !tags.some((t) => t.id === tag.id)) ?? [];
  const listId = `tag-options-${host}`;
  return (
    <div className="rounded-lg border p-3 text-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">标签</p>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => send(`sites/${encodeURIComponent(host)}/retag`))} title="用 AI 重新判断（人工添加和人工移除的标签不受影响）">
          {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Sparkles data-icon="inline-start" />}
          AI 重新打标签
        </Button>
      </div>
      <ErrorNotice message={error ?? dictionary.error} />
      <div className="flex flex-col gap-2">
        {dictionary.data?.dimensions.map((d) => {
          const own = tags.filter((tag) => tag.dimension === d.key);
          return (
            <div key={d.key} className="flex flex-wrap items-center gap-1.5">
              <span className="w-16 shrink-0 text-xs text-muted-foreground">{d.label}</span>
              {own.map((tag) => <TagChip key={tag.id} tag={tag} onRemove={() => void run(() => send(`sites/${encodeURIComponent(host)}/tags/${tag.id}`, undefined, "DELETE"))} />)}
              {!own.length && <span className="text-xs text-muted-foreground">—</span>}
            </div>
          );
        })}
      </div>
      <form
        className="mt-3 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          void run(async () => { await send(`sites/${encodeURIComponent(host)}/tags`, { dimension, name }); setName(""); });
        }}
      >
        <select aria-label="标签维度" className={selectClass} value={dimension} onChange={(e) => setDimension(e.target.value as TagDimension)}>
          {dictionary.data?.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
        </select>
        <Input className="h-8 w-48" list={listId} placeholder="选择已有或输入新标签" value={name} onChange={(e) => setName(e.target.value)} />
        <datalist id={listId}>{suggestions.map((tag) => <option key={tag.id} value={tag.name} />)}</datalist>
        <Button size="sm" type="submit" variant="outline" disabled={busy || !name.trim()}>
          <Plus data-icon="inline-start" />
          添加
        </Button>
      </form>
    </div>
  );
}

/** Dictionary management: create, rename, merge and delete tags. */
export function TagManagerDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const dictionary = useResource<TagsResponse>("tags");
  const [dimension, setDimension] = useState<TagDimension>("site_type");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const [merging, setMerging] = useState<{ id: number; into: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await task(); await dictionary.refresh(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "操作失败"); } finally { setBusy(false); }
  };
  const tags = dictionary.data?.tags ?? [];
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>管理标签</DialogTitle>
          <DialogDescription>标签由 AI 在探索时按“先复用、同义归一、确实没有才新建”的规则维护。这里可以新增、重命名、合并和删除；重命名和合并后，旧名称会作为同义词保留，AI 之后不会再重复创建。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error ?? dictionary.error} />
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void run(async () => { await send("tags", { dimension, name }); setName(""); });
          }}
        >
          <select aria-label="新标签维度" className={selectClass} value={dimension} onChange={(e) => setDimension(e.target.value as TagDimension)}>
            {dictionary.data?.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
          </select>
          <Input className="h-8 w-56" placeholder="新标签名称" value={name} onChange={(e) => setName(e.target.value)} />
          <Button size="sm" type="submit" disabled={busy || !name.trim()}>
            <Plus data-icon="inline-start" />
            新增标签
          </Button>
        </form>
        {dictionary.data?.dimensions.map((d) => {
          const own = tags.filter((tag) => tag.dimension === d.key);
          return (
            <section key={d.key}>
              <h3 className="mb-1 text-sm font-medium">{d.label} <span className="font-normal text-muted-foreground">· {own.length} 个 · {d.hint}</span></h3>
              <div className="rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>名称</TableHead>
                      <TableHead>来源</TableHead>
                      <TableHead className="text-right">站点数</TableHead>
                      <TableHead>同义词</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {own.map((tag) => (
                      <TagRow
                        key={tag.id}
                        tag={tag}
                        siblings={own.filter((other) => other.id !== tag.id)}
                        busy={busy}
                        editing={editing?.id === tag.id ? editing : null}
                        merging={merging?.id === tag.id ? merging : null}
                        setEditing={setEditing}
                        setMerging={setMerging}
                        onRename={(value) => run(async () => { await send(`tags/${tag.id}`, { name: value }, "PATCH"); setEditing(null); })}
                        onMerge={(intoId) => run(async () => { await send(`tags/${tag.id}/merge`, { intoId }); setMerging(null); })}
                        onDelete={() => { if (window.confirm(`删除标签「${tag.name}」？它会从 ${tag.siteCount} 个站点上移除。`)) void run(() => send(`tags/${tag.id}`, undefined, "DELETE")); }}
                      />
                    ))}
                    {!own.length && <TableRow><TableCell colSpan={5} className="py-4 text-center text-muted-foreground">暂无标签</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </div>
            </section>
          );
        })}
        <DialogFooter><Button variant="outline" onClick={onClose}>关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TagRow({ tag, siblings, busy, editing, merging, setEditing, setMerging, onRename, onMerge, onDelete }: {
  tag: Tag; siblings: Tag[]; busy: boolean;
  editing: { id: number; name: string } | null; merging: { id: number; into: string } | null;
  setEditing: (value: { id: number; name: string } | null) => void; setMerging: (value: { id: number; into: string } | null) => void;
  onRename: (name: string) => void; onMerge: (intoId: number) => void; onDelete: () => void;
}) {
  return (
    <TableRow>
      <TableCell>
        {editing ? (
          <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); onRename(editing.name); }}>
            <Input autoFocus className="h-7 w-40" value={editing.name} onChange={(e) => setEditing({ id: tag.id, name: e.target.value })} />
            <Button size="sm" type="submit" disabled={busy || !editing.name.trim()}>保存</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
          </form>
        ) : <span className="font-medium">{tag.name}</span>}
      </TableCell>
      <TableCell className="text-xs">{tag.source === "ai" ? `AI${tag.confidence != null ? ` · ${Math.round(tag.confidence * 100)}%` : ""}` : "人工"}</TableCell>
      <TableCell className="text-right tabular-nums">{tag.siteCount}</TableCell>
      <TableCell className="max-w-64 truncate text-xs text-muted-foreground" title={tag.aliases.join("、")}>{tag.aliases.join("、") || "—"}</TableCell>
      <TableCell className="text-right">
        {merging ? (
          <form className="flex justify-end gap-1" onSubmit={(e) => { e.preventDefault(); if (merging.into) onMerge(Number(merging.into)); }}>
            <select aria-label="合并到" className={cn(selectClass, "h-7 max-w-40")} value={merging.into} onChange={(e) => setMerging({ id: tag.id, into: e.target.value })}>
              <option value="">合并到…</option>
              {siblings.map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
            </select>
            <Button size="sm" type="submit" disabled={busy || !merging.into}>合并</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setMerging(null)}>取消</Button>
          </form>
        ) : (
          <div className="flex justify-end gap-1">
            <Button size="icon-sm" variant="ghost" aria-label={`重命名 ${tag.name}`} title="重命名" onClick={() => setEditing({ id: tag.id, name: tag.name })}><Pencil /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={`合并 ${tag.name}`} title="合并到其他标签" disabled={!siblings.length} onClick={() => setMerging({ id: tag.id, into: "" })}><GitMerge /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={`删除 ${tag.name}`} title="删除" onClick={onDelete}><Trash2 /></Button>
          </div>
        )}
      </TableCell>
    </TableRow>
  );
}

/** Batch tagging of existing sites, with an estimate first and live progress while it runs. */
export function BackfillDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [force, setForce] = useState(false);
  const [limit, setLimit] = useState("");
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = useResource<{ status: BackfillState; estimate: BackfillEstimate }>(`tags/backfill?force=${force ? 1 : 0}`, 2000, version);
  const status = info.data?.status;
  const estimate = info.data?.estimate;
  const act = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await task(); setVersion((v) => v + 1); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "操作失败"); } finally { setBusy(false); }
  };
  const planned = estimate ? (Number(limit) > 0 ? Math.min(Number(limit), estimate.pending) : estimate.pending) : 0;
  const percent = status && status.total ? Math.round((status.processed / status.total) * 100) : 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>批量补打标签</DialogTitle>
          <DialogDescription>只处理从未打过标签、或站点信息有变化的站点；每批 {estimate?.batchSize ?? 12} 个站点合并成一次模型调用，并共用精简的已有标签列表。已打过且没变化的站点不会再调用模型。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error ?? info.error} />
        {status?.running || (status && status.startedAt) ? (
          <div className="flex flex-col gap-2 text-sm">
            <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} /></div>
            <p>
              {status.running ? "进行中" : "上次运行已结束"}：{status.processed} / {status.total}，已打标签 {status.tagged}，新建标签 {status.created}，失败 {status.failed}
              <span className="text-muted-foreground"> · 约 {status.tokens.toLocaleString()} token{status.finishedAt ? ` · ${shortDate(status.finishedAt)}` : ""}</span>
            </p>
            {status.error && <p className="text-destructive">最近错误：{status.error}</p>}
          </div>
        ) : null}
        {!status?.running && estimate && (
          <div className="flex flex-col gap-3 rounded-lg border p-3 text-sm">
            <p>
              待处理 <b>{estimate.pending}</b> 个站点{force ? "（强制重打：包含已打过标签的站点）" : ""}，预计 {Math.ceil(planned / estimate.batchSize)} 次模型调用，约 {(Math.ceil(planned / estimate.batchSize) * 700 + planned * 150).toLocaleString()} token。
            </p>
            <label className="flex items-center gap-2">
              <Checkbox checked={force} onCheckedChange={(checked) => setForce(Boolean(checked))} />
              强制重打所有站点（会重复消耗模型费用）
            </label>
            <label className="flex items-center gap-2">
              本次最多处理
              <Input className="h-8 w-24" inputMode="numeric" placeholder="不限" value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ""))} />
              个站点（先小批量试跑看效果）
            </label>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          {status?.running ? (
            <Button variant="destructive" disabled={busy} onClick={() => void act(() => send("tags/backfill/stop"))}>停止</Button>
          ) : (
            <Button disabled={busy || !planned} onClick={() => void act(() => send("tags/backfill", { force, ...(Number(limit) > 0 ? { limit: Number(limit) } : {}) }))}>
              {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Sparkles data-icon="inline-start" />}
              开始补打
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
