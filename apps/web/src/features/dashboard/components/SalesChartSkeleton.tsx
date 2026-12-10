"use client";

import { Skeleton } from "antd";

const CHART_BAR_SLOTS = [
  { id: "bar-1", heightPercent: 42 },
  { id: "bar-2", heightPercent: 68 },
  { id: "bar-3", heightPercent: 54 },
  { id: "bar-4", heightPercent: 82 },
  { id: "bar-5", heightPercent: 60 },
  { id: "bar-6", heightPercent: 92 },
  { id: "bar-7", heightPercent: 74 },
  { id: "bar-8", heightPercent: 58 },
  { id: "bar-9", heightPercent: 86 },
  { id: "bar-10", heightPercent: 66 },
] as const;

export interface SalesChartSkeletonProps {
  label?: string;
}

/** Accessible bar-chart skeleton placeholder displayed while dashboard sales data loads. */
export function SalesChartSkeleton({ label = "Loading sales chart" }: SalesChartSkeletonProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className="flex h-[280px] flex-col justify-between pt-2"
    >
      <div className="flex flex-1 items-end gap-3 border-b border-line pb-3">
        {CHART_BAR_SLOTS.map((slot) => (
          <div
            key={slot.id}
            className="flex flex-1 items-end"
            style={{ height: `${slot.heightPercent}%` }}
          >
            <Skeleton.Node
              active
              className="!block !h-full !w-full"
              style={{ width: "100%", height: "100%", borderRadius: 4 }}
            />
          </div>
        ))}
      </div>
      <div className="mt-3 flex justify-between gap-4">
        <Skeleton.Input active size="small" className="!h-4 !w-14" />
        <Skeleton.Input active size="small" className="!h-4 !w-14" />
        <Skeleton.Input active size="small" className="!h-4 !w-14" />
      </div>
    </div>
  );
}
