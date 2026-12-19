import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { simulate, type SimContext } from "../research/sim.ts";
import { atrSeries, bufferAtr } from "../ta/risk.ts";
import { swings, type Swing } from "../ta/structure.ts";
import type { FwdRecord } from "./collect.ts";

/**
 * 前瞻记录的结算（纯函数，每次从 K 线重算，不存表）。三把尺子：
 * - 照做（`follow`）：有止损的，按页面的拿法——跟着新的结构点移动认错位（research/sim.ts 的 "structure"，同 E11–E19）；
 *   没有止损的（信号、指标翻转、红绿灯、放量冲击、价格锚定），固定持有 H 根，1R = 这个周期 1 倍 ATR（同信号研究）。
 * - 固定 2R（`r2`）：同一个入场和止损，先到 2R 还是先到止损。
 * - 持有 H 根（`hold`，按 ATR 计）和同期随机（`ctl`：同币、同周期、同方向，前后 30 天里每一根都这样持有的平均），
 *   两者之差就是“比随机好多少”。
 * 都扣来回成本 0.15%。K 线还不够的记为“进行中”。
 */

export const COST_PCT = 0.15;
/** 固定持有的根数（15 分钟 = 24 小时；其余同研究的默认持有期） */
export const HOLD: Record<string, number> = { "15m": 96, "1h": 24, "4h": 18, "1d": 10 };
/** 照做最长拿多久（15 分钟 7 天，同 E19；1 小时 7 天；4 小时 30 天；日线 90 天） */
export const MAX_BARS: Record<string, number> = { "15m": 672, "1h": 168, "4h": 180, "1d": 90 };
/** 随机对照的前后窗口 */
export const CTL_DAYS = 30;

export interface Settled {
  /** 照做的结果（R），null = 还没走完 */
  follow: number | null;
  /** 照做离场的时刻（秒） */
  exitT: number | null;
  r2: number | null;
  hold: number | null;
  ctl: number | null;
}

export interface Series {
  c: Candle[];
  times: number[];
  /** 用来移动认错位的 ATR 和摆动点（15 分钟盯盘用 1 小时的，同 E19） */
  ctx: SimContext;
  /** 固定持有用的 ATR（本周期） */
  atr: number[];
  /** 持有 H 根的毛收益（多头，ATR 计）和成本（ATR 计），没有为 NaN；前缀和给对照用 */
  gross: number[];
  costR: number[];
  pre: { g: number[]; k: number[]; n: number[] };
}

function lowerBound(arr: number[], x: number): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (arr[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** 一个币一个周期的结算数据。`hour` 给了（15 分钟）时，移动认错位用 1 小时的 ATR 和摆动点（同 research/watch.ts）。 */
export function buildSeries(c: Candle[], tf: Timeframe, hour?: Candle[], swingAtr = 2): Series {
  const atr = atrSeries(c);
  let ctx: SimContext;
  const buf = bufferAtr(null, 80);
  if (hour && hour.length > 20) {
    const times = c.map((x) => x.t);
    const hatr = atrSeries(hour);
    // 15 分钟第 k 根收盘时已收盘的最后一根 1 小时
    const hIdx: number[] = [];
    for (let k = 0, j = -1; k < c.length; k++) {
      while (j + 1 < hour.length && hour[j + 1].t + 3600 <= c[k].t + 900) j++;
      hIdx.push(j);
    }
    const at15 = (hourOpen: number) => lowerBound(times, hourOpen + 3600 - 900);
    const sw: Swing[] = swings(hour, hatr, swingAtr).map((s) => ({ ...s, i: lowerBound(times, hour[s.i].t), confirmedAt: at15(hour[s.confirmedAt].t) }));
    ctx = { c, atr: hIdx.map((j) => (j >= 0 ? hatr[j] : NaN)), swings: sw, buf, costPct: COST_PCT, maxBars: MAX_BARS[tf] };
  } else {
    ctx = { c, atr, swings: swings(c, atr, swingAtr), buf, costPct: COST_PCT, maxBars: MAX_BARS[tf] };
  }
  const H = HOLD[tf];
  const gross = c.map((x, i) => (i + H < c.length && atr[i] > 0 ? (c[i + H].c - x.c) / atr[i] : NaN));
  const costR = c.map((x, i) => (atr[i] > 0 ? ((COST_PCT / 100) * x.c) / atr[i] : NaN));
  const pre = { g: [0], k: [0], n: [0] };
  for (let i = 0; i < c.length; i++) {
    const ok = Number.isFinite(gross[i]);
    pre.g.push(pre.g[i] + (ok ? gross[i] : 0));
    pre.k.push(pre.k[i] + (ok ? costR[i] : 0));
    pre.n.push(pre.n[i] + (ok ? 1 : 0));
  }
  return { c, times: c.map((x) => x.t), ctx, atr, gross, costR, pre };
}

/** 一条记录的结算。决策那根 = 收盘时刻等于 `rec.t` 的那根；找不到（数据缺）时全为 null。 */
export function settle(rec: FwdRecord, s: Series): Settled {
  const none: Settled = { follow: null, exitT: null, r2: null, hold: null, ctl: null };
  const sec = TF_SECONDS[rec.tf];
  const i = lowerBound(s.times, rec.t - sec);
  if (i >= s.c.length || s.c[i].t !== rec.t - sec) return none;
  const d = rec.dir;
  const H = HOLD[rec.tf];
  const out: Settled = { ...none };
  // 固定持有（按这个周期自己的 ATR 计，和对照同一把尺子），入场 = 记录的入场参考
  const a = s.atr[i];
  if (i + H < s.c.length && a > 0) {
    out.hold = (d * (s.c[i + H].c - rec.entry)) / a - ((COST_PCT / 100) * rec.entry) / a;
    // 同期随机：前后 CTL_DAYS 天里每一根同方向持有 H 根
    const w = Math.round((CTL_DAYS * 86400) / sec);
    const lo = Math.max(0, i - w), hi = Math.min(s.c.length, i + w + 1);
    const n = s.pre.n[hi] - s.pre.n[lo];
    if (n > 0) out.ctl = (d * (s.pre.g[hi] - s.pre.g[lo]) - (s.pre.k[hi] - s.pre.k[lo])) / n;
  }
  if (rec.stop == null) {
    out.follow = out.hold;
    out.exitT = out.hold == null ? null : rec.t + H * sec;
    return out;
  }
  const R = d * (rec.entry - rec.stop);
  if (!(R > 0)) return out;
  // 在这根 K 线里成交的（盯盘“碰到就接”）：同一根碰到止损就算止损（保守，同 E19）
  if (rec.detail?.fillDuring && (d > 0 ? s.c[i].l <= rec.stop : s.c[i].h >= rec.stop)) {
    const r = -1 - ((COST_PCT / 100) * rec.entry) / R;
    return { ...out, follow: r, r2: r, exitT: rec.t };
  }
  const f = simulate(s.ctx, i, d, rec.stop, "structure", rec.entry);
  if (f) {
    out.follow = f.r;
    out.exitT = rec.t + f.bars * sec;
  }
  const t2 = simulate(s.ctx, i, d, rec.stop, "fixed2r", rec.entry);
  if (t2) out.r2 = t2.r;
  return out;
}

export interface RuleStats {
  rule: string;
  /** 全部 / 实时（收盘后 30 分钟内记下的）/ 已走完 */
  n: number;
  live: number;
  done: number;
  /** 以下都只算实时记录里走完的 */
  win: number | null;
  follow: number | null;
  r2: number | null;
  /** 持有 H 根比同期随机好多少（ATR 计） */
  edge: number | null;
  edgeN: number;
  /** 比随机的 t 值（均值 ÷ 标准误），少于 2 笔为 null */
  edgeT: number | null;
  /** BTC / ETH 各自比随机（ATR 计），没有为 null */
  edgeBtc: number | null;
  edgeEth: number | null;
  /** 1000U、每笔风险 1% × 仓位（半仓 0.5）、复利，按离场先后 */
  equity: number;
  maxDd: number;
  first: number | null;
  last: number | null;
}

/** 收盘后多久之内写下的算“实时” */
export const LIVE_SEC = 1800;

export const isLive = (rec: { t: number; recordedAt: number }) => rec.recordedAt / 1000 - rec.t <= LIVE_SEC;

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

export function ruleStats(rule: string, rows: { rec: FwdRecord & { recordedAt: number }; s: Settled }[]): RuleStats {
  const live = rows.filter((x) => isLive(x.rec));
  const done = live.filter((x) => x.s.follow != null);
  let eq = 1000, peak = 1000, dd = 0;
  for (const x of [...done].sort((a, b) => (a.s.exitT ?? 0) - (b.s.exitT ?? 0))) {
    eq *= 1 + 0.01 * x.rec.size * x.s.follow!;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, 1 - eq / peak);
  }
  const withEdge = live.filter((x) => x.s.hold != null && x.s.ctl != null);
  const edges = withEdge.map((x) => x.s.hold! - x.s.ctl!);
  const coinEdge = (coin: string) => mean(withEdge.filter((x) => x.rec.coin === coin).map((x) => x.s.hold! - x.s.ctl!));
  let edgeT: number | null = null;
  if (edges.length >= 2) {
    const m = mean(edges)!;
    const sd = Math.sqrt(edges.reduce((a, x) => a + (x - m) ** 2, 0) / (edges.length - 1));
    edgeT = sd > 0 ? m / (sd / Math.sqrt(edges.length)) : null;
  }
  const r2 = done.filter((x) => x.s.r2 != null).map((x) => x.s.r2!);
  return {
    rule, n: rows.length, live: live.length, done: done.length,
    win: done.length ? done.filter((x) => x.s.follow! > 0).length / done.length : null,
    follow: mean(done.map((x) => x.s.follow!)),
    r2: mean(r2),
    edge: mean(edges), edgeN: edges.length, edgeT, edgeBtc: coinEdge("BTC"), edgeEth: coinEdge("ETH"),
    equity: eq, maxDd: dd,
    first: rows.length ? Math.min(...rows.map((x) => x.rec.t)) : null,
    last: rows.length ? Math.max(...rows.map((x) => x.rec.t)) : null,
  };
}

/** 一条规则至少要这么多笔实时、走完的记录才说结论 */
export const MIN_N = 30;

export type FwdVerdict = "few" | "better" | "worse" | "same";

/**
 * 前瞻的初步结论（只看比随机）：样本不足 / 暂时好于随机（≥ 0.1 ATR 且 t ≥ 2，BTC、ETH 都不为负）/ 暂时比随机差（t ≤ −2）/ 和随机分不开。
 * 10 个币走势相关、同一段行情，t 值偏乐观，所以只叫“暂时”，正式结论仍按研究框架。
 */
export function fwdVerdict(st: Pick<RuleStats, "edge" | "edgeN" | "edgeT" | "edgeBtc" | "edgeEth">): FwdVerdict {
  if (st.edgeN < MIN_N || st.edge == null || st.edgeT == null) return "few";
  if (st.edge >= 0.1 && st.edgeT >= 2 && (st.edgeBtc ?? 0) >= 0 && (st.edgeEth ?? 0) >= 0) return "better";
  if (st.edgeT <= -2) return "worse";
  return "same";
}

export const VERDICT_TEXT: Record<FwdVerdict, string> = {
  few: "样本不足",
  better: "暂时好于随机",
  worse: "暂时比随机差",
  same: "和随机分不开",
};
