// R10 归档标签漂移判定。只读本地归档与 5 分钟 K 线，不进入引擎，不改任何状态。
//
// 背景：data.binance.vision 的 metrics 归档里，create_time 标签并不稳定。正常行的内容描述
// [T−300, T)，漂移行的内容描述 [T, T+300)。判定方法是把每一行对到候选偏移（−900…+900 秒）
// 对应的 5 分钟 K 线上，用两个独立判据比较：
//   主判据 takerRatio：r ÷ (1+r) 对该 K 线的 tbv ÷ v（同一量纲，逐值可比）；
//   辅判据隐含标记价：oiUsd ÷ oi 对该 K 线收盘价（标记价与收盘价不是同一个量，只作旁证）。
// 两个判据都要求「最佳值低于上限，且次佳值大于最佳的 MARGIN 倍」，否则记为不可判定。
// 两者都可信却不一致时取 takerRatio：它在各时段都与 K 线逐值一致，标记价法在剧烈波动时会误判。

export type Bar5 = { c: number; v: number; tbv: number };
export type MetricRow = { t: number; oi: number; oiUsd: number; ratio: number };
export type DriftClass = {
  /** 判定的内容偏移（秒）；null 表示不可判定 */
  offset: number | null;
  /** 结论来自哪个判据 */
  by: "both" | "taker" | "price" | "none";
  takerOffset: number | null;
  priceOffset: number | null;
};

export const DRIFT_OFFSETS = [-900, -600, -300, 0, 300, 600, 900];
/** takerRatio 占比的绝对差上限 */
export const TAKER_CAP = 2e-3;
/** 隐含标记价对收盘价的相对差上限 */
export const PRICE_CAP = 1e-3;
/** 次佳值至少是最佳值的这么多倍才算可信 */
export const MARGIN = 3;
/** 一天至少要有这么多可判定的行才参与日分类 */
export const MIN_DAY_ROWS = 20;
/** 漂移行占比达到这个值的日子记为「漂移日」 */
export const SHIFTED_DAY_SHARE = 0.95;
/** 漂移行占比不超过这个值的日子记为「正常日」 */
export const NORMAL_DAY_SHARE = 0.05;

export function classifyRow(row: MetricRow, bars: Map<number, Bar5>): DriftClass {
  const implied = row.oiUsd / row.oi;
  const cand: { off: number; pd: number; td: number }[] = [];
  for (const off of DRIFT_OFFSETS) {
    // 偏移 off 表示内容实际对应标签之后 off 秒；该内容覆盖的 K 线开盘时刻是 t + off − 300。
    const b = bars.get(row.t + off - 300);
    if (!b || !(b.v > 0) || !(b.c > 0)) continue;
    cand.push({
      off,
      pd: Math.abs(implied / b.c - 1),
      td: Math.abs(row.ratio / (1 + row.ratio) - b.tbv / b.v),
    });
  }
  const none: DriftClass = {
    offset: null,
    by: "none",
    takerOffset: null,
    priceOffset: null,
  };
  if (cand.length < 2) return none;
  const byT = [...cand].sort((a, b) => a.td - b.td);
  const takerOffset =
    byT[0].td < TAKER_CAP && byT[1].td > byT[0].td * MARGIN ? byT[0].off : null;
  const byP = [...cand].sort((a, b) => a.pd - b.pd);
  const priceOffset =
    byP[0].pd < PRICE_CAP && byP[1].pd > byP[0].pd * MARGIN ? byP[0].off : null;
  if (takerOffset != null && priceOffset != null)
    return {
      offset: takerOffset,
      by: takerOffset === priceOffset ? "both" : "taker",
      takerOffset,
      priceOffset,
    };
  if (takerOffset != null)
    return { offset: takerOffset, by: "taker", takerOffset, priceOffset };
  if (priceOffset != null)
    return { offset: priceOffset, by: "price", takerOffset, priceOffset };
  return none;
}

export type DriftInput = { t: number; day: string; cls: DriftClass };
type Bucket = {
  rows: number;
  classified: number;
  o0: number;
  o300: number;
  other: number;
};
const bucket = (): Bucket => ({ rows: 0, classified: 0, o0: 0, o300: 0, other: 0 });
const iso = (t: number) => new Date(t * 1000).toISOString();

export function summarizeDrift(items: DriftInput[]) {
  const offsets: Record<string, number> = {};
  const byTaker: Record<string, number> = {};
  const byPrice: Record<string, number> = {};
  const byMonth: Record<string, Bucket> = {};
  const dayStats: Record<string, Bucket> = {};
  let classified = 0,
    ambiguous = 0,
    takerConfident = 0,
    priceConfident = 0,
    bothConfident = 0,
    agree = 0,
    disagree = 0;
  const shiftedTimes: number[] = [];
  const bump = (m: Record<string, number>, k: string) =>
    (m[k] = (m[k] ?? 0) + 1);
  for (const it of items) {
    const c = it.cls;
    const ms = (byMonth[it.day.slice(0, 7)] ??= bucket());
    const ds = (dayStats[it.day] ??= bucket());
    ms.rows++;
    ds.rows++;
    if (c.takerOffset != null) {
      takerConfident++;
      bump(byTaker, String(c.takerOffset));
    }
    if (c.priceOffset != null) {
      priceConfident++;
      bump(byPrice, String(c.priceOffset));
    }
    if (c.takerOffset != null && c.priceOffset != null) {
      bothConfident++;
      if (c.takerOffset === c.priceOffset) agree++;
      else disagree++;
    }
    if (c.offset == null) {
      ambiguous++;
      continue;
    }
    classified++;
    bump(offsets, String(c.offset));
    ms.classified++;
    ds.classified++;
    if (c.offset === 0) {
      ms.o0++;
      ds.o0++;
    } else if (c.offset === 300) {
      ms.o300++;
      ds.o300++;
      shiftedTimes.push(it.t);
    } else {
      ms.other++;
      ds.other++;
    }
  }
  // 日分类
  const days = { normal: 0, shifted: 0, mixed: 0, thin: 0 };
  const mixedDays: {
    day: string;
    classified: number;
    shifted: number;
    share: number;
  }[] = [];
  const shiftedDays: string[] = [];
  for (const day of Object.keys(dayStats).sort()) {
    const v = dayStats[day];
    if (v.classified < MIN_DAY_ROWS) {
      days.thin++;
      continue;
    }
    const share = v.o300 / v.classified;
    if (share >= SHIFTED_DAY_SHARE) {
      days.shifted++;
      shiftedDays.push(day);
    } else if (share <= NORMAL_DAY_SHARE) days.normal++;
    else {
      days.mixed++;
      mixedDays.push({
        day,
        classified: v.classified,
        shifted: v.o300,
        share: +share.toFixed(3),
      });
    }
  }
  // 漂移日的连续日期区间
  const ranges: { from: string; to: string; days: number }[] = [];
  for (const day of shiftedDays) {
    const last = ranges.at(-1);
    if (
      last &&
      Date.parse(day + "T00:00:00Z") - Date.parse(last.to + "T00:00:00Z") ===
        86400000
    ) {
      last.to = day;
      last.days++;
    } else ranges.push({ from: day, to: day, days: 1 });
  }
  // 行级连续区间：相邻漂移行间隔不超过 1 小时就并成一段，按覆盖的不同小时数计长
  shiftedTimes.sort((a, b) => a - b);
  const segs: { from: number; last: number; hours: Set<number> }[] = [];
  for (const t of shiftedTimes) {
    const last = segs.at(-1);
    if (last && t - last.last <= 3600) {
      last.last = t;
      last.hours.add(Math.floor(t / 3600));
    } else segs.push({ from: t, last: t, hours: new Set([Math.floor(t / 3600)]) });
  }
  const longestSegments = segs
    .map((s) => ({ from: iso(s.from), to: iso(s.last), hours: s.hours.size }))
    .sort((a, b) => b.hours - a.hours)
    .slice(0, 10);
  let beyond = 0;
  for (const [k, v] of Object.entries(offsets))
    if (Number(k) !== 0 && Number(k) !== 300) beyond += v;
  const shifted = offsets["300"] ?? 0;
  return {
    rows: items.length,
    classified,
    ambiguous,
    takerConfident,
    priceConfident,
    bothConfident,
    agree,
    disagree,
    offsets,
    byTaker,
    byPrice,
    shiftedShare: classified ? shifted / classified : null,
    beyond300: {
      count: beyond,
      share: classified ? beyond / classified : null,
    },
    byMonth,
    days,
    shiftedDayCount: shiftedDays.length,
    firstShiftedDay: shiftedDays[0] ?? null,
    lastShiftedDay: shiftedDays.at(-1) ?? null,
    ranges,
    mixedDays,
    segments: segs.length,
    longestSegments,
  };
}
