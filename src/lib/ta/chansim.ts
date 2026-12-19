import type { Candle } from "../types.ts";
import { computeChan } from "./chan.ts";

/**
 * 缠论实盘模拟（E52，2026-12-19）。**页面和研究共用这一份**（scripts/research-data/e52.ts）：
 * - `sightChan`：和缠论页同一套 `computeChan`、同样只看最近 600 根，逐根收盘重算，记下每个买卖点**第一次出现**的那根和当时的收盘价，
 *   以及它后来有没有从图上消失。缠论页把点标在极点那根，看着准；这里记的是当时真能看到的。
 * - `simulate`：按事先定好的规则，在第一次出现那根收盘后的下一根开盘入场，止损在端点外 0.8 倍 ATR，三种离场。
 * - `account`：1000U、每笔风险 1%、复利。
 * 只描述按规则做的真实结果，不是交易信号：E52 的 138 种组合没有一种能用（`CHANSIM_FACTS`）。
 */

export const CHANSIM_RULES = {
  /** 和 analysis.ts 的 DISPLAY_BARS 一样：缠论页只拿最近 600 根算 */
  window: 600,
  /** 端点在最近 40 根以内才算新出现（窗口挪动“补”出来的旧点不算） */
  fresh: 40,
  /** 止损 = 端点外 0.8 倍 ATR（扫损缓冲 p80 的默认值） */
  bufAtr: 0.8,
  minRiskAtr: 0.3,
  maxRiskAtr: 8,
  /** 来回成本 */
  cost: 0.0015,
  chandAtr: 3,
  maxBars: { X2: 120, XC: 240, XO: 240 } as Record<ExitRule, number>,
  equity: 1000,
  riskPct: 0.01,
} as const;

export type ChanCls = "1" | "2" | "3";
export type ExitRule = "X2" | "XC" | "XO";
export type FilterRule = "F0" | "F1" | "F2";

export interface Sighting {
  /** 第一次出现的那根（下标） */
  k: number;
  /** 端点那根（下标） */
  gi: number;
  type: string;
  cls: ChanCls;
  side: 1 | -1;
  /** 端点价（缠论页上写的价） */
  price: number;
  /** 端点那根的开盘时刻（秒，缠论页上写的时间） */
  t: number;
  /** 第一次出现那根的收盘时刻（秒） */
  seenT: number;
  /** 第一次出现时的收盘价 */
  seenPrice: number;
  /** 最后一次还在图上的那根下标（之后消失；到最后一根还在则等于最后一根；端点滑出 600 根窗口也算不在） */
  last: number;
}

export interface ChanRun {
  bars: Candle[];
  atr: number[];
  sightings: Sighting[];
  /** 端点早已过去、窗口挪动后才“补”出来的点（缠论页上会出现，模拟不做） */
  late: Sighting[];
  /** 每根收盘时最近一个中枢的上沿 / 下沿（没有为 NaN） */
  zg: number[];
  zd: number[];
  /** 每根收盘时最近一个已出现的买卖点方向（1 买 / −1 卖 / 0 还没有） */
  lastSide: number[];
  /** 按出现的那根下标索引 */
  byK: Map<number, Sighting[]>;
}

/** Wilder ATR(14)，前 14 根用简单平均起步（同 E30–E52 的研究脚本） */
export function wilderAtr(b: Candle[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let atr = NaN, sum = 0;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= n) {
      sum += tr;
      if (i === n) atr = sum / n;
    } else atr = (atr * (n - 1) + tr) / n;
    out[i] = atr;
  }
  return out;
}

/**
 * 逐根收盘重算缠论（只看最近 `window` 根），从下标 `from` 起记录新出现的买卖点。
 * `step` = 周期秒数（算收盘时刻用）。
 */
export function sightChan(bars: Candle[], step: number, from = 0, window: number = CHANSIM_RULES.window, fresh: number = CHANSIM_RULES.fresh): ChanRun {
  const n = bars.length;
  const zg = new Array<number>(n).fill(NaN), zd = new Array<number>(n).fill(NaN), lastSide = new Array<number>(n).fill(0);
  const sightings: Sighting[] = [];
  const late: Sighting[] = [];
  const byK = new Map<number, Sighting[]>();
  const seen = new Map<string, Sighting>();
  let side = 0;
  const start = Math.max(window - 1, from);
  for (let k = start; k < n; k++) {
    const off = k - window + 1;
    const res = computeChan(bars.slice(off, k + 1));
    const z = res.zhongshus[res.zhongshus.length - 1];
    if (z) (zg[k] = z.zg), (zd[k] = z.zd);
    for (const p of res.points) {
      const gi = off + p.i;
      const key = p.type + "|" + gi;
      const s = seen.get(key);
      if (s) {
        s.last = k;
        continue;
      }
      const sg: Sighting = {
        k, gi, type: p.type, cls: p.type[0] as ChanCls, side: p.type.endsWith("买") ? 1 : -1, price: p.price,
        t: bars[gi].t, seenT: bars[k].t + step, seenPrice: bars[k].c, last: k,
      };
      seen.set(key, sg);
      if (gi < k - fresh) {
        // 窗口挪动后“补”出来的旧点：图上会出现，但当时早就过去了，不做
        if (k > start) late.push(sg);
        continue;
      }
      sightings.push(sg);
      const list = byK.get(k);
      if (list) list.push(sg);
      else byK.set(k, [sg]);
      side = sg.side;
    }
    lastSide[k] = side;
  }
  return { bars, atr: wilderAtr(bars), sightings, late, zg, zd, lastSide, byK };
}

export interface Settled {
  xi: number;
  exit: number;
  /** 扣成本和资金费后的 R */
  r: number;
  /** 最后一根还没离场（按最后收盘算） */
  open: boolean;
  why: "止损" | "止盈 2R" | "吊灯止损" | "反向买卖点" | "到最长持有" | "还拿着";
}

/**
 * 从第 `ei` 根开盘入场走到离场。同一根先算止损，跳空按开盘价成交；吊灯只在收盘后上移；
 * 反向点离场 = 同级别出现第一个反向买卖点后下一根开盘。`fund(t)` = 这根 K 线里结算的资金费率合计（没有就 0）。
 */
export function settle(run: Pick<ChanRun, "bars" | "atr" | "byK">, ei: number, d: 1 | -1, stop0: number, exit: ExitRule, fund?: (t: number) => number): Settled {
  const b = run.bars;
  const entry = b[ei].o, risk = Math.abs(entry - stop0), a = run.atr[ei - 1];
  const tgt = entry + d * 2 * risk;
  let stop = stop0, ext = entry, xi = -1, px = NaN;
  let why: Settled["why"] = "到最长持有";
  const lastI = b.length - 1;
  const maxI = Math.min(lastI, ei + CHANSIM_RULES.maxBars[exit] - 1);
  for (let k = ei; k <= maxI; k++) {
    const x = b[k];
    if (d === 1 ? x.l <= stop : x.h >= stop) {
      xi = k;
      px = d === 1 ? Math.min(stop, k === ei ? Math.min(entry, x.o) : x.o) : Math.max(stop, k === ei ? Math.max(entry, x.o) : x.o);
      why = stop === stop0 ? "止损" : "吊灯止损";
      break;
    }
    if (exit === "X2" && (d === 1 ? x.h >= tgt : x.l <= tgt)) {
      xi = k;
      px = d === 1 ? Math.max(tgt, k === ei ? tgt : x.o) : Math.min(tgt, k === ei ? tgt : x.o);
      why = "止盈 2R";
      break;
    }
    if (exit === "XC") {
      ext = d === 1 ? Math.max(ext, x.h) : Math.min(ext, x.l);
      stop = d === 1 ? Math.max(stop, ext - CHANSIM_RULES.chandAtr * a) : Math.min(stop, ext + CHANSIM_RULES.chandAtr * a);
    }
    if (exit === "XO" && k + 1 < b.length && run.byK.get(k)?.some((s) => s.side === -d)) {
      xi = k + 1;
      px = b[k + 1].o;
      why = "反向买卖点";
      break;
    }
  }
  let open = false;
  if (xi < 0) {
    xi = maxI;
    px = b[maxI].c;
    open = maxI === lastI && maxI < ei + CHANSIM_RULES.maxBars[exit] - 1;
    why = open ? "还拿着" : "到最长持有";
  }
  let f = 0;
  if (fund) for (let k = ei; k <= xi; k++) f += fund(b[k].t);
  const pct = (d * (px - entry)) / entry - CHANSIM_RULES.cost - d * f;
  return { xi, exit: px, r: (pct * entry) / risk, open, why };
}

/** 事先定好的三套规则（E52 登记，页面不挑、不改） */
export interface Product {
  id: "short" | "trend" | "lead";
  name: string;
  tf: "15m" | "1h" | "4h";
  higher: "1h" | "4h" | "1d";
  /** 买卖点类别，A = 全部 */
  cls: ChanCls | "A";
  filter: FilterRule;
  exit: ExitRule;
  /** 候选：回测里最好的一行之一，事后挑出来的，未达标 */
  candidate: boolean;
  rule: string;
}

export const PRODUCTS: Product[] = [
  { id: "short", name: "短线单", tf: "15m", higher: "1h", cls: "A", filter: "F2", exit: "X2", candidate: false, rule: "15 分钟出现买卖点、1 小时最近一个买卖点同方向才做；止损在端点外 0.8 倍 ATR，赚到 2 倍止损距离（2R）就走" },
  { id: "trend", name: "趋势单", tf: "4h", higher: "1d", cls: "A", filter: "F2", exit: "XC", candidate: false, rule: "4 小时出现买卖点、日线最近一个买卖点同方向才做；止损同上，之后按 3 倍 ATR 吊灯跟着走，不设止盈" },
  { id: "lead", name: "线索：1 小时一类点", tf: "1h", higher: "4h", cls: "1", filter: "F2", exit: "XO", candidate: true, rule: "只做 1 小时的 1买 / 1卖、4 小时最近一个买卖点同方向；止损同上，1 小时出现反向买卖点就走" },
];

export interface SimTrade {
  product: Product["id"];
  side: 1 | -1;
  type: string;
  /** 端点（缠论页上的点） */
  pointT: number;
  pointPrice: number;
  /** 第一次出现 */
  seenT: number;
  seenPrice: number;
  /** 入场：下一根开盘 */
  entryT: number;
  entry: number;
  stop: number;
  exitT: number;
  exit: number;
  r: number;
  open: boolean;
  why: Settled["why"];
}

export interface Skip {
  sighting: Sighting;
  why: string;
}

/** 大级别在第 k 根收盘时最近一根已收盘 K 线的下标 */
export function higherIndex(lo: Candle[], loStep: number, hi: Candle[], hiStep: number): number[] {
  const out = new Array<number>(lo.length).fill(-1);
  for (let k = 0, j = -1; k < lo.length; k++) {
    while (j + 1 < hi.length && hi[j + 1].t + hiStep <= lo[k].t + loStep) j++;
    out[k] = j;
  }
  return out;
}

/** 大级别过滤：F0 不过滤；F1 大级别收盘在最近中枢外同侧；F2 大级别最近一个买卖点同方向 */
export function passFilter(f: FilterRule, hi: Pick<ChanRun, "bars" | "zg" | "zd" | "lastSide">, j: number, d: 1 | -1): boolean {
  if (f === "F0") return true;
  if (j < 0) return false;
  if (f === "F1") return d === 1 ? hi.bars[j].c > hi.zg[j] : hi.bars[j].c < hi.zd[j];
  return hi.lastSide[j] === d;
}

/**
 * 按一套规则把出现过的买卖点变成交易（同一时间只拿一笔）。`fromT` 之前出现的点不做。
 * 返回交易和没做的点（原因）。
 */
export function simulate(p: Pick<Product, "id" | "cls" | "filter" | "exit">, lo: ChanRun, hi: ChanRun, loStep: number, hiStep: number, opts: { fromT?: number; fund?: (t: number) => number } = {}): { trades: SimTrade[]; skips: Skip[] } {
  const b = lo.bars;
  const hIdx = higherIndex(b, loStep, hi.bars, hiStep);
  const trades: SimTrade[] = [];
  const skips: Skip[] = [];
  let busy = -1;
  for (const s of lo.sightings) {
    if (p.cls !== "A" && s.cls !== p.cls) continue;
    if (opts.fromT != null && s.seenT < opts.fromT) continue;
    const ei = s.k + 1;
    if (ei >= b.length) {
      skips.push({ sighting: s, why: "下一根还没开盘" });
      continue;
    }
    const a = lo.atr[s.k], d = s.side;
    if (!(a > 0)) continue;
    if (!passFilter(p.filter, hi, hIdx[s.k], d)) {
      skips.push({ sighting: s, why: "大级别方向不同" });
      continue;
    }
    if (busy >= ei) {
      skips.push({ sighting: s, why: "已经拿着一笔" });
      continue;
    }
    const stop = s.price - d * CHANSIM_RULES.bufAtr * a, risk = d * (b[ei].o - stop);
    if (!(risk >= CHANSIM_RULES.minRiskAtr * a && risk <= CHANSIM_RULES.maxRiskAtr * a)) {
      skips.push({ sighting: s, why: risk < CHANSIM_RULES.minRiskAtr * a ? "离止损太近" : "离止损太远" });
      continue;
    }
    const res = settle(lo, ei, d, stop, p.exit, opts.fund);
    busy = res.xi;
    trades.push({
      product: p.id as Product["id"], side: d, type: s.type, pointT: s.t, pointPrice: s.price, seenT: s.seenT, seenPrice: s.seenPrice,
      entryT: b[ei].t, entry: b[ei].o, stop, exitT: b[res.xi].t + loStep, exit: res.exit, r: res.r, open: res.open, why: res.why,
    });
  }
  return { trades, skips };
}

export interface AccountView {
  from: number;
  start: number;
  end: number;
  pnl: number;
  trades: number;
  wins: number;
  /** 平均赚 / 平均亏（R），没有为 NaN */
  avgWin: number;
  avgLoss: number;
  /** 期内最大回撤（比例） */
  maxDd: number;
  /** 期内平仓的每笔平均 R */
  avgR: number;
  /** 还拿着的那笔 */
  openR: number | null;
}

/** 1000U、每笔风险 1%、复利：`from` 之后平仓的交易（还拿着的按最后收盘算浮盈） */
export function account(trades: SimTrade[], from: number, equity: number = CHANSIM_RULES.equity, riskPct: number = CHANSIM_RULES.riskPct): AccountView {
  const ts = trades.filter((t) => t.exitT > from && t.entryT >= from - 0).sort((a, b) => a.exitT - b.exitT);
  let eq = equity, peak = equity, dd = 0;
  const closed = ts.filter((t) => !t.open);
  for (const t of closed) {
    eq *= 1 + riskPct * t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, 1 - eq / peak);
  }
  const open = ts.find((t) => t.open) ?? null;
  const end = open ? eq * (1 + riskPct * open.r) : eq;
  const wins = closed.filter((t) => t.r > 0), losses = closed.filter((t) => t.r <= 0);
  const avg = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
  return {
    from, start: equity, end, pnl: end - equity, trades: closed.length, wins: wins.length,
    avgWin: avg(wins.map((t) => t.r)), avgLoss: avg(losses.map((t) => t.r)), maxDd: dd, avgR: avg(closed.map((t) => t.r)), openR: open ? open.r : null,
  };
}

/** E52 的数字（BTC + ETH，2020-01 起，样本外 = 2025-12-19 之后）。页面上关于“效果”只能说这些。 */
export const CHANSIM_FACTS = {
  short: { perTrade: -0.19, random: -0.26, perWeek: 12, winRate: 35, payoff: 1.41, monthMedian: -103, monthUp: 19, total: "6 年 1000U 亏光", verdict: "没有优势" },
  trend: { perTrade: -0.08, random: -0.03, perWeek: 0.8, winRate: 30, payoff: 2.02, monthMedian: -7, monthUp: 33, total: "6 年 1000U → 827U，最大回撤 22%", verdict: "没有优势" },
  lead: { perTrade: 0.26, random: -0.05, perWeek: 0.7, winRate: 27, payoff: 3.65, monthMedian: -1, monthUp: 38, total: "6 年 1000U → 1,678U，最大回撤 18%；BTC 每笔比随机好 0.71R，ETH 反而差 0.07R，不显著", verdict: "候选，未达标" },
  rows: 138,
  passed: "没有一行能用：形式上过线的只有 5 分钟三类点（比随机好 0.12R），但每笔本身亏 0.39R，手续费就吃掉约 0.5R",
  repaint: "买卖点在端点后约 1 根出现，出现时离端点约 0.8–1.4 倍 ATR；30–50% 的点 100 根内从图上消失",
  example: "ETH 1 小时 2026 年 12 月初的 1买 1,242.7：当时实际出现的 1买在 1,322（出现时价格 1,387，之后又跌到 1,242）；1,242.7 这个点要到 10 天后窗口挪动才第一次出现，那时价格已经是 1,398.7",
} as const;

/** 前瞻起点：这一天之后的结果不在回测里，只记录（线索要看这段） */
export const FORWARD_FROM = Date.UTC(2026, 11, 19) / 1000;
