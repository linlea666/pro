"use client";

import type { RangeStateView } from "@/lib/range/view";

/** 研究页签（第 4 步填充：模型对照、冻结预警统计、可执行回测、导出） */
export function ResearchTab({ coin, tf }: { coin: string; tf: string; state: RangeStateView }) {
  return (
    <div className="card p-6 text-sm text-ink-2">
      {coin} {tf} 的研究报告还没生成。
    </div>
  );
}
