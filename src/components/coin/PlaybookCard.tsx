"use client";

import type { WatchView } from "@/lib/watch";
import { distText, playLines, zoneTitle, type PlayCase } from "@/lib/ta/playbook";
import { fmtPrice } from "./format";
import { fmtWhen } from "./plan-ui";
import { FamilyTag, watchLevelFamily } from "./level-tags";
import { StatePill } from "./watch-ui";

/**
 * 剧本卡（实时盯盘页签）：把盯盘两侧的状态写成交易者常用的剧本——上面压力区（空的剧本）、下面支撑区（多的剧本），
 * 每条写“到了等什么、错了在哪认、收盘穿过之后怎样”，现在该看的那条亮起来，底下一句前后变化。
 * 状态、关键位、止损都是盯盘引擎算好的（src/lib/ta/playbook.ts 只整理），两边都写，不替用户选方向。
 * `children`：亮的那条已转强 / 转弱时，放在卡片底部的入场和仓位（新手模式）。
 */
export function PlaybookCard({ v, head, children }: { v: WatchView; head: boolean; children?: React.ReactNode }) {
  const p = v.playbook;
  if (!p) return null;
  return (
    <section className="card overflow-hidden">
      <div className="p-5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
          <span>接下来的两种剧本 · 只按收盘的 15 分钟 K 线判断</span>
          {v.replay && <span className="rounded-full border border-warn px-2 py-0.5 text-warn">回放</span>}
        </div>
        {head && <h2 className="mt-2 text-lg font-semibold leading-snug">{v.headline}</h2>}
        <div className="mt-3 space-y-2">
          <CaseBlock c={p.upper} dir={-1} lit={p.lit?.dir === -1 ? p.lit : null} />
          <div className="num flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-lg bg-panel-2 px-3 py-2 text-[13px]">
            <span>
              {v.replay ? "回放时的价格" : "现价"} <b className="text-base">{fmtPrice(v.price)}</b>
            </span>
            {!p.lit && <span className="text-ink-2">两边都还没到位：等价格过来</span>}
            {v.forming && [v.long, v.short].some((s) => s.piercing) && <span className="text-[12px] text-warn">正在刺穿关键位（以收盘为准）</span>}
          </div>
          <CaseBlock c={p.lower} dir={1} lit={p.lit?.dir === 1 ? p.lit : null} />
        </div>
        {p.change && (
          <p className="mt-3 text-[13px] leading-relaxed text-ink-2">
            <span className="mr-1.5 rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-3">前后变化</span>
            {p.change.t != null && <span className="num mr-1 text-[12px] text-ink-3">{fmtWhen(p.change.t + 900)} 收盘</span>}
            {p.change.text}
          </p>
        )}
        <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
          价位和状态都是按规则自动算的，不预测会先到哪一边；亮起来的是现在该盯的那条。区间是 0.25 倍 1 小时 ATR 内挨在一起的几个关键位。
        </p>
      </div>
      {children}
    </section>
  );
}

function CaseBlock({ c, dir, lit }: { c: PlayCase | null; dir: 1 | -1; lit: { after: boolean } | null }) {
  const title = `${zoneTitle(dir)} · ${dir > 0 ? "多" : "空"}的剧本`;
  if (!c) {
    return (
      <div className="rounded-lg border border-line px-3 py-2 text-[13px] text-ink-3">
        {title}：附近没有要盯的关键{dir > 0 ? "低" : "高"}点
      </div>
    );
  }
  const l = playLines(c);
  const zone = c.zone.hi - c.zone.lo > 1e-9 ? `${fmtPrice(c.zone.lo)} – ${fmtPrice(c.zone.hi)}` : fmtPrice(c.level);
  const bar = dir > 0 ? "border-l-up" : "border-l-down";
  return (
    <div className={`rounded-lg border border-l-4 ${bar} px-3 py-2.5 ${lit ? "border-accent/60 bg-accent-soft/30 ring-1 ring-accent" : "border-line opacity-80"}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[13px] font-semibold">{title}</span>
        <b className="num text-[15px]">{zone}</b>
        <span className="num text-[12px] text-ink-3">{distText(c.distPct)}</span>
        <span className="ml-auto">
          <StatePill state={c.state} dir={dir} />
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {c.zone.kinds.map((k, i) => (
          <FamilyTag key={k} family={watchLevelFamily(k)} small>
            {c.zone.names[i]}
          </FamilyTag>
        ))}
      </div>
      <dl className="mt-2 grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-[13px] leading-relaxed">
        <dt className="text-ink-3">{l.when === "已经碰到" ? "现在" : "如果"}</dt>
        <dd>
          {l.when === "已经碰到" ? "" : `${l.when} → `}
          <span className={lit && !lit.after ? "font-medium" : ""}>{l.wait}</span>
        </dd>
        <dt className="text-ink-3">认错</dt>
        <dd className="text-ink-2">{l.stop}</dd>
        <dt className="text-ink-3">之后</dt>
        <dd className={lit?.after ? "font-medium text-warn" : "text-ink-2"}>{l.after}</dd>
      </dl>
    </div>
  );
}
