"use client";
import type { Dashboard } from "@/lib/pmi/page";
import { DIM_NAMES, PHASE_NAMES, directionName } from "@/lib/pmi/display";

type Brief = NonNullable<Dashboard["brief"]>;
const box = "rounded-2xl border border-line bg-panel p-4 sm:p-5";
const pct = (n: number | null | undefined, d = 0) =>
  n == null ? "暂无" : `${(n * 100).toFixed(d)}%`;
const bj = (t: number) =>
  new Date((t + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(5, 16);
const QUALITY = {
  ok: null,
  partial: "部分数据缺失",
  missing: "数据缺失",
} as const;

/** The beginner's first screen: six questions answered from the current hour, never a trade call. */
export function SixQuestions({ brief }: { brief: Brief }) {
  return (
    <section className={box} aria-labelledby="six-q">
      <h2 id="six-q" className="text-lg font-semibold">
        现在的合约市场：六个问题
      </h2>
      <p className="mt-2 text-sm leading-6 text-ink-2">{brief.environment}</p>
      <ol className="mt-4 grid gap-3 sm:grid-cols-2">
        {brief.questions.map((q, i) => (
          <li key={q.id} className="rounded-xl bg-panel-2 p-3">
            <p className="text-xs text-ink-3">
              {i + 1}. {q.question}
            </p>
            <p className="mt-1 font-medium">
              {q.answer}
              {QUALITY[q.quality] && (
                <span className="ml-2 rounded-full bg-warn-soft px-2 py-0.5 text-xs text-warn">
                  {QUALITY[q.quality]}
                </span>
              )}
            </p>
            <p className="mt-1 text-xs leading-5 text-ink-2">{q.detail}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Account shares now, 24 hours and 7 days ago. Percent first; the page's account cards keep the raw ratio. */
export function StructureCompare({ brief }: { brief: Brief }) {
  const rows = [
    ["全账户（按人数）", "all"],
    ["大户账户（按人数）", "topAccount"],
    ["大户持仓（按仓位）", "topPosition"],
  ] as const;
  const cols = [
    ["7 天前", brief.compare.d7],
    ["24 小时前", brief.compare.h24],
    ["现在", brief.compare.now],
  ] as const;
  return (
    <section className={box} aria-labelledby="compare">
      <h3 id="compare" className="font-medium">
        多头占比：7 天前 → 24 小时前 → 现在
      </h3>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[320px] text-sm">
          <thead className="text-left text-xs text-ink-3">
            <tr>
              <th className="pb-2 font-normal">口径</th>
              {cols.map(([name]) => (
                <th key={name} className="pb-2 text-right font-normal">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {rows.map(([name, key]) => (
              <tr key={key} className="border-t border-line">
                <td className="py-2">{name}</td>
                {cols.map(([col, snap]) => (
                  <td key={col} className="py-2 text-right">
                    {pct(snap?.[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-ink-3">
        表里是净多头的比例；“暂无”表示那个时点没有存下读数。
      </p>
    </section>
  );
}

/** Six independent dimensions: what each says, since when, how it would end. */
export function Dimensions({ brief, pro }: { brief: Brief; pro: boolean }) {
  return (
    <section className={box} aria-labelledby="dims">
      <h3 id="dims" className="font-medium">
        六个维度（各自独立，不合成分数）
      </h3>
      <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {brief.dims.map((d) => (
          <li key={d.key} className="rounded-xl bg-panel-2 p-3 text-sm">
            <p className="text-xs text-ink-3">{DIM_NAMES[d.key]}</p>
            <p className="mt-1 font-medium">{directionName(d.key, d.direction)}</p>
            <p className="mt-1 text-xs text-ink-2">
              {[
                d.phase !== "none" && PHASE_NAMES[d.phase],
                d.direction != null && d.since != null && `自 ${bj(d.since)} 起 ${d.hours} 小时`,
                d.rank?.value != null && `分位 ${pct(d.rank.value)}（${d.rank.spanDays} 天）`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {d.invalidation && (
              <p className="mt-1 text-xs text-ink-2">结束条件：{d.invalidation}</p>
            )}
            {pro && (
              <p className="mt-1 text-xs text-ink-3">
                数据：{d.quality === "ok" ? "完整" : QUALITY[d.quality]} · 来源：{d.sources.join("；")}
                {d.key === "external" && " · 只描述，未进入研究"}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Hour-to-hour changes of the last 7 days, newest first. */
export function Timeline({ brief }: { brief: Brief }) {
  return (
    <section className={box} aria-labelledby="timeline">
      <h3 id="timeline" className="font-medium">
        最近 7 天发生了什么
      </h3>
      {brief.timeline.length ? (
        <ol className="mt-3 space-y-2 text-sm">
          {brief.timeline.map((e) => (
            <li key={`${e.asOf}-${e.key}`} className="flex gap-3">
              <span className="shrink-0 tabular-nums text-ink-3">{bj(e.asOf)}</span>
              <span>{e.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-2 text-sm text-ink-2">这 7 天里各维度和结构都没有变化，或还没有存下足够的小时。</p>
      )}
      <p className="mt-3 text-xs text-ink-3">时间为北京时间；只记录方向的变化，数据缺失不算事件。</p>
    </section>
  );
}
