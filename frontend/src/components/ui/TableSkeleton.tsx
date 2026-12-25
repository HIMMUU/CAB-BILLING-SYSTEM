'use client';

import React from 'react';

interface TableSkeletonProps {
  rows?: number;
  columns?: number;
}

const WIDTH_PATTERN = ['w-20', 'w-32', 'w-24', 'w-28', 'w-36', 'w-20', 'w-16', 'w-24'];

export default function TableSkeleton({ rows = 6, columns = 8 }: TableSkeletonProps) {
  return (
    <div className="w-full overflow-hidden" aria-busy="true" aria-label="Loading records">
      <div className="border-b border-slate-100 bg-slate-50 px-5 py-3.5 grid gap-4" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {Array.from({ length: columns }).map((_, cIdx) => (
          <div key={cIdx} className="h-3 rounded skeleton-shimmer w-16 opacity-80" />
        ))}
      </div>
      <div className="divide-y divide-slate-100 bg-white">
        {Array.from({ length: rows }).map((_, rIdx) => (
          <div
            key={rIdx}
            className="px-5 py-4 grid gap-4 items-center"
            style={{
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              animationDelay: `${rIdx * 40}ms`,
            }}
          >
            {Array.from({ length: columns }).map((_, cIdx) => (
              <div key={cIdx} className="space-y-1.5">
                <div
                  className={`h-3.5 rounded-md skeleton-shimmer ${
                    WIDTH_PATTERN[(rIdx + cIdx) % WIDTH_PATTERN.length]
                  } max-w-full`}
                />
                {cIdx === 1 && (
                  <div className="h-2.5 rounded-md skeleton-shimmer w-20 opacity-60" />
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
