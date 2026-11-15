/**
 * 稳定币供应（E49，2026-11-15）：ETF 买盘页的一行，只描述稳定币总量 30 天变了多少、在一年里排第几、哪几个币变得最多。
 * E49 回测（2020 年起，DefiLlama 总量 / USDT+USDC，Binance 现货 BTC 日线）：收缩之前 BTC 已经平均跌了 16–19%，
 * 之后 3 / 7 / 30 天和所有日子没有可证明的差别；扩张之后偏涨但都在 2020–2025 牛市里、不显著、最近 12 个月没有样本。
 * 所以这一行**不叫征兆、不预测**，`STABLE_FACT` 是页面唯一能说的研究结论。纯函数，数据由 `data/stablecoins.ts` 提供。
 */

export const STABLE_RULES = {
  /** 变化按多少天算 */
  window: 30,
  /** 排位：和之前多少天的 30 天变化比 */
  rankDays: 365,
  /** 页面图上画多少天 */
  chartDays: 365,
  /** 只列变化至少这么多的币（美元） */
  minMover: 1e8,
  /** 列几个币 */
  movers: 2,
  /** 最新一天超过这么多天就当作数据过期，不显示 */
  staleDays: 3,
} as const;

export const STABLE_FACT =
  "稳定币多半是跟着价格走的：历史上（2020 年起）30 天明显收缩之前，BTC 已经平均跌了 16–19%，之后 3 / 7 / 30 天和平时没有可证明的差别；明显扩张之后偏涨，但都在 2020–2025 年的牛市里，也不显著（E49）。这一行不是征兆。";

/** 每天 00:00 UTC 的稳定币总量（美元）。 */
export interface StableDay {
  day: string;
  total: number;
}

/** 单个稳定币 30 天的变化（DefiLlama 的 circulatingPrevMonth）。 */
export interface StableMover {
  symbol: string;
  now: number;
  change: number;
}

export interface StableView {
  day: string;
  total: number;
  change: number;
  pct: number;
  /** 之前一年里 30 天变化比现在小的天数占比（0 = 一年最低，1 = 一年最高）；不到半年数据为 null */
  rank: number | null;
  /** 和总量同方向变得最多的几个币 */
  movers: StableMover[];
  /** 最近 `chartDays` 天的 30 天变化（美元） */
  series: { day: string; change: number }[];
}

const DAY = 86400;
const dayNum = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000 / DAY;

/** 第 i 天的 30 天变化：要求正好有 30 天前那一天。 */
function changeAt(days: StableDay[], idx: Map<string, number>, i: number): number | null {
  const n = dayNum(days[i].day) - STABLE_RULES.window;
  const j = idx.get(new Date(n * DAY * 1000).toISOString().slice(0, 10));
  return j == null ? null : days[i].total - days[j].total;
}

/** 由每日总量（按日期排好）和各币变化算出页面这一行；数据不够 30 天或已过期时返回 null。 */
export function stableView(days: StableDay[], movers: StableMover[], nowSec: number): StableView | null {
  if (!days.length) return null;
  const last = days[days.length - 1];
  if (nowSec / DAY - dayNum(last.day) > STABLE_RULES.staleDays + 1) return null;
  const idx = new Map(days.map((d, i) => [d.day, i]));
  const i = days.length - 1;
  const change = changeAt(days, idx, i);
  if (change == null) return null;
  const prevTotal = last.total - change;
  const pct = prevTotal > 0 ? change / prevTotal : 0;
  const before: number[] = [];
  for (let k = i - 1; k >= 0 && dayNum(days[k].day) >= dayNum(last.day) - STABLE_RULES.rankDays; k--) {
    const c = changeAt(days, idx, k);
    if (c != null) before.push(c / Math.max(1, days[k].total - c));
  }
  const rank = before.length >= STABLE_RULES.rankDays / 2 ? before.filter((x) => x < pct).length / before.length : null;
  const series: StableView["series"] = [];
  for (let k = Math.max(0, i - STABLE_RULES.chartDays + 1); k <= i; k++) {
    const c = changeAt(days, idx, k);
    if (c != null) series.push({ day: days[k].day, change: c });
  }
  const same = movers
    .filter((m) => Math.abs(m.change) >= STABLE_RULES.minMover && Math.sign(m.change) === Math.sign(change))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
    .slice(0, STABLE_RULES.movers);
  return { day: last.day, total: last.total, change, pct, rank, movers: same, series };
}

const yi = (usd: number, sign = true) => {
  const a = Math.abs(usd);
  const s = sign ? (usd >= 0 ? "+" : "−") : "";
  return `${s}${a >= 1e10 ? Math.round(a / 1e8).toLocaleString("en-US") : (a / 1e8).toFixed(1)} 亿`;
};

/** “一年里最低 3%” / “一年里最高 10%” / “一年里居中”。 */
export function stableRankText(rank: number | null): string | null {
  if (rank == null) return null;
  if (rank <= 0.2) return `在之前一年里属于最低的 ${Math.max(1, Math.round(rank * 100))}%`;
  if (rank >= 0.8) return `在之前一年里属于最高的 ${Math.max(1, Math.round((1 - rank) * 100))}%`;
  return "在之前一年里大小居中";
}

/** 页面和命令行共用的一句话（不含研究结论）。 */
export function stableLine(v: StableView): string {
  const mv = v.movers.length
    ? `，${v.change < 0 ? "减" : "增"}得最多的是 ${v.movers.map((m) => `${m.symbol} ${yi(m.change)}`).join("、")}`
    : "";
  return `稳定币总量 ${yi(v.total, false)}美元，30 天 ${yi(v.change)}（${v.pct >= 0 ? "+" : "−"}${Math.abs(v.pct * 100).toFixed(1)}%）${mv}。`;
}
