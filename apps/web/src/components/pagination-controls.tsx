"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";

export type PaginationState = {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

type PaginationControlsProps = {
  pagination: PaginationState;
  isLoading?: boolean;
  onPageChange: (page: number) => void;
};

export function PaginationControls({
  pagination,
  isLoading = false,
  onPageChange,
}: PaginationControlsProps) {
  const totalPages = Math.max(1, pagination.totalPages);
  const page = Math.min(Math.max(1, pagination.page), totalPages);
  const start = pagination.total === 0 ? 0 : (page - 1) * pagination.pageSize + 1;
  const end = Math.min(pagination.total, page * pagination.pageSize);

  return (
    <div className="flex flex-col gap-2 border-t border-slate-200 px-3 py-3 text-sm text-slate-600 sm:flex-row sm:items-center sm:justify-between">
      <div>
        第 {page}/{totalPages} 页，显示 {start}-{end} 条，共 {pagination.total} 条
      </div>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => onPageChange(page - 1)}
          disabled={isLoading || page <= 1}
        >
          <ChevronLeft className="size-4" />
          上一页
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onPageChange(page + 1)}
          disabled={isLoading || page >= totalPages}
        >
          下一页
          <ChevronRight className="size-4" />
        </Button>
      </div>
    </div>
  );
}
