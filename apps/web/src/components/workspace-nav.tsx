"use client";

import { Check, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** 同一组导航在小屏上只展示当前项，菜单内仍可直接切到任一页面。 */
export function WorkspaceNav<T extends string>({
  label, items, current, onSelect, primary = false,
}: {
  label: string;
  items: ReadonlyArray<{ id: T; label: string; compactLabel?: string }>;
  current: string;
  onSelect: (id: T) => void;
  primary?: boolean;
}) {
  const selected = items.find((item) => item.id === current);
  return (
    <nav aria-label={label} className="flex shrink-0 items-center">
      <div className={cn("hidden md:flex", primary ? "gap-5 pl-2.5 lg:gap-7" : "gap-0.5")}>
        {items.map((item) => (
          <button
            type="button"
            key={item.id}
            aria-current={item.id === current ? "page" : undefined}
            onClick={() => onSelect(item.id)}
            className={cn(
              "shrink-0 whitespace-nowrap text-slate-600 transition-colors hover:text-sky-700 focus-visible:outline-sky-600",
              primary
                ? "h-14 border-b-2 border-transparent text-sm font-medium aria-[current=page]:border-sky-600 aria-[current=page]:font-semibold aria-[current=page]:text-slate-950"
                : "h-8 rounded-md px-2.5 text-[13px] hover:bg-slate-50 aria-[current=page]:bg-sky-50 aria-[current=page]:font-medium aria-[current=page]:text-sky-800",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="md:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={selected ? `${label}，当前${selected.label}` : label}
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap hover:bg-slate-100",
              primary ? "text-[13px] text-slate-800" : "bg-sky-50 text-sky-800",
            )}
          >
            {selected?.compactLabel ?? selected?.label ?? label}
            <ChevronDown className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-40">
            {items.map((item) => (
              <DropdownMenuItem key={item.id} onClick={() => onSelect(item.id)} aria-current={item.id === current ? "page" : undefined}>
                {item.label}
                {item.id === current && <Check className="ml-auto size-4 text-sky-700" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </nav>
  );
}
