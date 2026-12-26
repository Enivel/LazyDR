"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { Popover } from "@base-ui/react/popover";
import { X } from "lucide-react";
import { Table } from "@/components/ui/table";

type Details = {
  context: string;
  total: number;
  unit: "项目" | "标签" | "分发站点";
  children: () => ReactNode;
};

/** 同一张表共用一个浮层，只有打开的那一项才渲染明细。 */
export function DetailsGroup({ children }: { children: ReactNode }) {
  const [pinned, setPinned] = useState(false);
  return (
    <Popover.Root<Details> onOpenChange={(open, event) => {
      if (event.reason === "trigger-hover" && pinned) {
        event.cancel();
        return;
      }
      if (event.reason === "trigger-press") {
        // Base UI 长时间悬停后首次点击默认关闭，这里统一为首次固定、再次收起。
        if (!open && !pinned) event.cancel();
        setPinned(open || !pinned);
      } else if (!open) {
        setPinned(false);
      }
    }}>
      {({ payload }) => (
        <>
          {children}
          <Popover.Portal>
            <Popover.Positioner className="z-[70]" sideOffset={6} collisionPadding={12}>
              <Popover.Popup
                className="flex max-h-[min(24rem,var(--available-height))] w-80 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border bg-popover text-sm text-popover-foreground shadow-lg outline-none"
                onClick={(event) => event.stopPropagation()}
              >
                {payload && (
                  <>
                    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <Popover.Title className="font-medium">全部 {payload.total} 个{payload.unit}</Popover.Title>
                        <Popover.Description className="truncate text-xs text-muted-foreground" title={payload.context}>
                          {payload.context}
                        </Popover.Description>
                      </div>
                      {!pinned && <span className="text-xs text-muted-foreground">点击数字固定</span>}
                      <Popover.Close aria-label="关闭明细" className="grid size-7 place-items-center rounded-md hover:bg-muted">
                        <X className="size-4" />
                      </Popover.Close>
                    </div>
                    <div className="min-h-0 overflow-y-auto overscroll-contain px-3 py-2 text-xs whitespace-normal [overflow-wrap:anywhere]">
                      {payload.children()}
                    </div>
                  </>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </>
      )}
    </Popover.Root>
  );
}

export function DetailsTable(props: ComponentProps<typeof Table>) {
  return <DetailsGroup><Table {...props} /></DetailsGroup>;
}

export function DetailsButton({ visible = 0, ...details }: Details & { visible?: number }) {
  if (details.total <= visible) return null;
  const label = `${visible ? "另 " : ""}${details.total - visible} 个${details.unit}`;
  return (
    <Popover.Trigger
      type="button"
      openOnHover
      delay={180}
      closeDelay={120}
      payload={details}
      aria-label={`${label}，查看${details.context}的全部${details.unit}`}
      className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded text-xs font-medium whitespace-nowrap text-sky-700 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring aria-expanded:underline dark:text-sky-400"
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </Popover.Trigger>
  );
}

export function StatusDetail({ name, children }: { name: string; children: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 py-1.5">
      <span className="min-w-0">{name}</span>
      {children}
    </li>
  );
}
