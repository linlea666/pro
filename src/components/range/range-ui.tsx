"use client";

import type { ReactNode } from "react";
import type { RangeEvent } from "@/lib/range/engine";
import type { Quality } from "@/lib/range/view";

export type Mode = "beginner" | "pro" | "research";

export const EVENT_NAME: Record<RangeEvent["type"], string> = {
  box_formed: "成箱",
  break_up: "收盘上破",
  break_down: "收盘下破",
  sweep_up: "上扫（影线越过上沿、收盘在内）",
  sweep_down: "下扫（影线越过下沿、收盘在内）",
  double_sweep: "双扫",
  near_top: "进入上沿观察区",
  near_bottom: "进入下沿观察区",
  absorb_sell: "上沿疑似吸收",
  absorb_buy: "下沿疑似吸收",
  warn_up: "上破预警（冻结）",
  warn_down: "下破预警（冻结）",
  warn_cancel: "预警观察取消（原预测照样结算）",
  warn_hit: "预警结算：限时同向",
  warn_wrong: "预警结算：限时反向",
  warn_timeout: "预警结算：超时没突破",
  retest: "突破后回踩候选",
  follow_invalid: "突破后失效",
  follow_end: "突破观察期结束（不保证延续）",
  buffer_confirmed: "突破幅度确认",
  failed3: "三根内收回箱体",
};

export const EVENT_GROUPS: { id: string; name: string; types: RangeEvent["type"][] }[] = [
  { id: "all", name: "全部", types: [] },
  { id: "box", name: "成箱 / 突破", types: ["box_formed", "break_up", "break_down"] },
  { id: "warn", name: "预警", types: ["warn_up", "warn_down", "warn_cancel", "warn_hit", "warn_wrong", "warn_timeout"] },
  { id: "edge", name: "边界", types: ["sweep_up", "sweep_down", "double_sweep", "near_top", "near_bottom", "absorb_sell", "absorb_buy"] },
  { id: "after", name: "突破后", types: ["retest", "follow_invalid", "follow_end", "buffer_confirmed", "failed3"] },
];

/** 北京时间 */
export const bj = (sec: number | null | undefined, withYear = false) =>
  sec == null
    ? "—"
    : new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai", ...(withYear ? { year: "numeric" } : {}), month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function px(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  return x.toLocaleString("en-US", { maximumFractionDigits: a >= 1000 ? 1 : a >= 1 ? 2 : 4, minimumFractionDigits: a >= 1000 ? 1 : 0 });
}

export const pct = (x: number | null | undefined, digits = 1) => (x == null || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : ""}${x.toFixed(digits)}%`);
export const pctPlain = (x: number | null | undefined, digits = 0) => (x == null || !Number.isFinite(x) ? "—" : `${x.toFixed(digits)}%`);
export const score = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x)} 分 / 100`);

export const QUALITY_NAME: Record<Quality, string> = {
  valid: "完整",
  partial: "部分",
  missing: "缺数",
  stale: "过期",
  unsupported: "未接入",
  estimated: "估算",
};

export function QualityBadge({ q, label }: { q: Quality; label?: string }) {
  const cls = q === "valid" ? "bg-up-soft text-up" : q === "partial" || q === "stale" || q === "estimated" ? "bg-warn-soft text-ink" : "bg-panel-2 text-ink-3";
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${cls}`}>
      {label && <span>{label}</span>}
      <b className="font-medium">{QUALITY_NAME[q]}</b>
    </span>
  );
}

/** 方向：颜色之外都带文字（色弱也能分清） */
export function DirTag({ dir, missing = "缺数" }: { dir: number | null | undefined; missing?: string }) {
  if (dir == null) return <span className="rounded bg-panel-2 px-1.5 py-0.5 text-[11px] text-ink-3">{missing}</span>;
  if (dir === 0) return <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[11px] text-ink">中性</span>;
  return dir > 0 ? <span className="rounded bg-up-soft px-1.5 py-0.5 text-[11px] text-up">↑ 偏多</span> : <span className="rounded bg-down-soft px-1.5 py-0.5 text-[11px] text-down">↓ 偏空</span>;
}

export function Row({ k, children, hint }: { k: ReactNode; children: ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line/60 py-1.5 text-[13px] last:border-0" title={hint}>
      <span className="shrink-0 text-ink-3">{k}</span>
      <span className="min-w-0 text-right text-ink num">{children}</span>
    </div>
  );
}

export function Toggle<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex items-center gap-1 rounded-full border border-line p-1 text-sm">
      {options.map(([k, name]) => (
        <button key={k} role="radio" aria-checked={value === k} onClick={() => onChange(k)} className={`rounded-full px-3 py-1 ${value === k ? "bg-ink text-bg" : "text-ink-2"}`}>
          {name}
        </button>
      ))}
    </div>
  );
}

export function cssVar(name: string) {
  return typeof document === "undefined" ? "" : getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export const RESEARCH_NOTE = "研究信号：历史上没有证明优势，不构成开仓信号。";
