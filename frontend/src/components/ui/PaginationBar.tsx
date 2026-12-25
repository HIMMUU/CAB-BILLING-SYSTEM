'use client';

import React, { useMemo } from 'react';

interface PaginationBarProps {
  page: number;
  totalPages: number;
  total?: number;
  limit: number;
  loading?: boolean;
  onPageChange: (page: number) => void;
  onLimitChange?: (limit: number) => void;
  limitOptions?: number[];
  itemLabel?: string;
}

function getPageItems(page: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const items: Array<number | 'ellipsis'> = [1];
  const left = Math.max(2, page - 1);
  const right = Math.min(totalPages - 1, page + 1);

  if (left > 2) items.push('ellipsis');
  for (let i = left; i <= right; i++) items.push(i);
  if (right < totalPages - 1) items.push('ellipsis');
  items.push(totalPages);
  return items;
}

export default function PaginationBar({
  page,
  totalPages,
  total,
  limit,
  loading = false,
  onPageChange,
  onLimitChange,
  limitOptions = [10, 20, 50],
  itemLabel = 'records',
}: PaginationBarProps) {
  const safeTotalPages = Math.max(1, totalPages || 1);
  const items = useMemo(() => getPageItems(page, safeTotalPages), [page, safeTotalPages]);
  const start = total && total > 0 ? (page - 1) * limit + 1 : 0;
  const end = total && total > 0 ? Math.min(page * limit, total) : 0;

  return (
    <div className="border-t border-slate-200/80 px-5 py-3.5 bg-slate-50/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 select-none">
      {/* Left: Range summary & page size */}
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
        <span className="font-medium">
          {typeof total === 'number' ? (
            total === 0 ? (
              `No ${itemLabel}`
            ) : (
              <>
                Showing <strong className="text-slate-900 font-semibold">{start}–{end}</strong> of{' '}
                <strong className="text-slate-900 font-semibold">{total}</strong> {itemLabel}
              </>
            )
          ) : (
            <>
              Page <strong className="text-slate-900 font-semibold">{page}</strong> of{' '}
              <strong className="text-slate-900 font-semibold">{safeTotalPages}</strong>
            </>
          )}
        </span>

        {onLimitChange && (
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-500">
            <span>Rows:</span>
            <select
              value={limit}
              disabled={loading}
              onChange={(e) => onLimitChange(Number(e.target.value))}
              className="bg-white border border-slate-200 rounded-md px-2 py-1 text-xs font-semibold text-slate-800 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100 transition cursor-pointer disabled:opacity-50"
            >
              {limitOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        )}

        {loading && (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-blue-600 animate-fade-in">
            <svg className="animate-spin h-3.5 w-3.5" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
              />
            </svg>
            Updating…
          </span>
        )}
      </div>

      {/* Right: Page buttons */}
      {safeTotalPages > 1 && (
        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => onPageChange(Math.max(1, page - 1))}
            className="px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 hover:border-slate-300 active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none transition cursor-pointer"
          >
            ← Prev
          </button>

          {items.map((item, idx) =>
            item === 'ellipsis' ? (
              <span key={`e-${idx}`} className="px-1.5 text-xs text-slate-400">
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                disabled={loading}
                onClick={() => onPageChange(item)}
                className={`min-w-[30px] h-[30px] px-2 text-xs font-semibold rounded-lg border transition active:scale-[0.95] cursor-pointer disabled:opacity-60 ${
                  item === page
                    ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100 hover:border-slate-300'
                }`}
              >
                {item}
              </button>
            ),
          )}

          <button
            type="button"
            disabled={page >= safeTotalPages || loading}
            onClick={() => onPageChange(Math.min(safeTotalPages, page + 1))}
            className="px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 hover:border-slate-300 active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none transition cursor-pointer"
          >
            Next →
          </button>
        </div>
      )}
    </div>
  );
}
