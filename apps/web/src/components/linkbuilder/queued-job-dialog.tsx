"use client";

import { useEffect, useRef, type ComponentProps } from "react";
import { activeHumanPath, api, humanHint, type AttentionPage } from "./api";
import { useResource } from "./common";
import { JobDialog } from "./jobs";

/** 只前进到同一范围内仍然保留页面的任务。跳过不发送任何决策，轮到末尾时回到队首。 */
export function QueuedJobDialog({ projectId, waiting, onSelect, onNotify, ...props }: ComponentProps<typeof JobDialog> & {
  projectId?: string | null;
  waiting: boolean;
  onSelect: (id: string) => void;
  onNotify: (message: string) => void;
}) {
  const queue = useResource<AttentionPage>(waiting ? activeHumanPath(projectId) : null, 5000);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [props.id, projectId]);

  return <JobDialog {...props} hasNextHuman={(queue.data?.total ?? 0) > 1}
    onAdvanceHuman={async (id, action, message) => {
      if (id !== props.id) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      try {
        // 操作完成后重新读取，不沿用打开弹窗时的快照。旧版 API 可能忽略分组，需再检查现场标记。
        let first: string | undefined;
        let next: string | undefined;
        let passed = action !== "skip";
        for (let page = 1; ; page++) {
          const result = await api<AttentionPage>(activeHumanPath(projectId, page), { signal });
          if (signal.aborted) return;
          if (result.attentionSummary?.verification == null) break;
          for (const job of result.records) {
            if (job.id === id) { passed = true; continue; }
            if (job.status !== "needs_human" || !humanHint(job) || (projectId && job.projectId !== projectId)) continue;
            first ??= job.id;
            if (passed) { next = job.id; break; }
          }
          if (next || page >= result.totalPages || !result.records.length) break;
        }
        next ??= first;
        if (next) {
          if (message) onNotify(message);
          onSelect(next);
        } else if (action === "skip") {
          onNotify("当前没有其他可以接管的页面。");
          void queue.refresh();
        } else {
          props.onClose();
          onNotify(message || "当前没有其他等待接管的页面。");
        }
      } catch {
        if (signal.aborted) return;
        if (action !== "skip") props.onClose();
        onNotify(`${message ?? ""}下一页加载失败，请从待处理列表打开。`);
      }
    }} />;
}
