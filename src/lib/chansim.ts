import type { Candle, Timeframe } from "./types.ts";
import { getKlines, PRIMARY_SOURCE, readStored } from "./data/klines.ts";
import { fundingHistory } from "./data/perp.ts";
import { logger } from "./server/log.ts";
import {
  account, CHANSIM_FACTS, CHANSIM_RULES, FORWARD_FROM, PRODUCTS, sightChan, simulate,
  type AccountView, type ChanRun, type Product, type SimTrade, type Sighting,
} from "./ta/chansim.ts";

/**
 * 缠论实盘模拟页（/chansim）的服务端组装：读本地已收盘 K 线，按缠论页同一套算法逐根重放，
 * 记下每个买卖点第一次出现的时刻和价格，再按三套事先定好的规则模拟 1000U 账户。
 * 重放只用当时已经收盘的 K 线，所以“前瞻起点以来”的结果就是当时按页面会看到的、照做会得到的。
 * 每个币算一次约 1 秒（15 分钟 90 天），缓存到下一根 15 分钟收盘；同一个币同时只算一次。
 */

export const CHANSIM_COINS = ["BTC", "ETH"] as const;
export type ChanSimCoin = (typeof CHANSIM_COINS)[number];
export const isChanSimCoin = (c: string): c is ChanSimCoin => (CHANSIM_COINS as readonly string[]).includes(c);

const STEP: Record<string, number> = { "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
const DAY = 86400;
/** 页面看的最长一段：最近 90 天 */
const SPAN_DAYS = 90;
const SIGNAL_ROWS = 15;
/** 事后补出来的点一次会冒出好几个，列表里最多放最近 4 个 */
const LATE_ROWS = 4;

export interface SignalRow {
  type: string;
  side: 1 | -1;
  /** 缠论页上写的：端点那根的时间和价格 */
  pointT: number;
  pointPrice: number;
  /** 第一次出现：那根收盘的时刻和收盘价 */
  seenT: number;
  seenPrice: number;
  /** 出现时离端点多远（%，朝交易方向为正 = 已经走开了） */
  gapPct: number;
  /** 后来从图上消失的时刻（还在为 null） */
  goneT: number | null;
  /** 这一周期对应的那套规则有没有做 */
  traded: boolean;
  skip: string | null;
  /** 端点早已过去、窗口挪动后才“补”出来的点 */
  late: boolean;
}

export interface WindowView {
  label: string;
  acct: AccountView;
}

export interface ProductView {
  product: Product;
  facts: (typeof CHANSIM_FACTS)["short" | "trend" | "lead"];
  windows: WindowView[];
  /** 最近的交易，新的在前 */
  trades: SimTrade[];
  open: SimTrade | null;
}

export interface ChanSimPage {
  coin: ChanSimCoin;
  /** 最新一根已收盘 15 分钟 K 线的收盘时刻（秒） */
  asOf: number;
  price: number;
  products: ProductView[];
  signals: Record<"15m" | "1h" | "4h", SignalRow[]>;
  rules: typeof CHANSIM_RULES;
  forwardFrom: number;
  computedAt: number;
  ms: number;
}

const closedOnly = (bars: Candle[], step: number, nowSec: number) => bars.filter((b) => b.t + step <= nowSec);

/** 读多少根：最近 90 天（线索从前瞻起点起，取更长的）+ 600 根预热 + 余量 */
function need(tf: Timeframe, nowSec: number): number {
  const fromSec = Math.min(nowSec - SPAN_DAYS * DAY, tf === "15m" ? Infinity : FORWARD_FROM);
  return Math.ceil((nowSec - fromSec) / STEP[tf]) + CHANSIM_RULES.window + 50;
}

function fundOf(coin: string, nowSec: number, days: number): (t: number) => number {
  const rows = fundingHistory(coin, nowSec, days);
  const m = new Map<number, number>();
  for (const r of rows) m.set(r.t, r.rate);
  // 一根 K 线里结算的费率合计（结算时刻在 [t, t + step)）：按小时桶查
  const byHour = new Map<number, number>();
  for (const [t, f] of m) {
    const h = Math.floor(t / 3600) * 3600;
    byHour.set(h, (byHour.get(h) ?? 0) + f);
  }
  return (t: number) => byHour.get(Math.floor(t / 3600) * 3600) ?? 0;
}

/** 15 分钟 / 4 小时的 K 线里，资金费按小时桶查会漏掉中间的小时：按周期展开 */
function fundFor(step: number, hourly: (t: number) => number): (t: number) => number {
  if (step <= 3600) return (t) => (t % 3600 === 0 ? hourly(t) : 0);
  return (t) => {
    let s = 0;
    for (let h = t; h < t + step; h += 3600) s += hourly(h);
    return s;
  };
}

export function buildSignals(run: ChanRun, step: number, product: Product | undefined, trades: SimTrade[], skips: Map<Sighting, string>): SignalRow[] {
  const n = run.bars.length;
  const rows = [...run.sightings.slice(-SIGNAL_ROWS), ...run.late.slice(-LATE_ROWS)].sort((a, b) => b.seenT - a.seenT).slice(0, SIGNAL_ROWS);
  const lateSet = new Set(run.late);
  return rows.map((s) => {
    // 端点滑出窗口（600 根后）是正常离开，不算消失
    const horizon = Math.min(n - 1, s.gi + CHANSIM_RULES.window - 1);
    const gone = s.last < horizon;
    if (lateSet.has(s))
      return {
        type: s.type, side: s.side, pointT: s.t, pointPrice: s.price, seenT: s.seenT, seenPrice: s.seenPrice,
        gapPct: (s.side * (s.seenPrice - s.price) * 100) / s.price, goneT: gone ? run.bars[s.last].t + 2 * step : null,
        traded: false, skip: "事后补出来的旧点", late: true,
      };
    const traded = trades.some((t) => t.seenT === s.seenT && t.type === s.type);
    let skip: string | null = null;
    if (!traded) skip = product && product.cls !== "A" && product.cls !== s.cls ? `这套规则只做 ${product.cls} 类点` : skips.get(s) ?? (product ? "不在模拟时段" : null);
    return {
      type: s.type, side: s.side, pointT: s.t, pointPrice: s.price, seenT: s.seenT, seenPrice: s.seenPrice,
      gapPct: (s.side * (s.seenPrice - s.price) * 100) / s.price,
      goneT: gone ? run.bars[s.last].t + 2 * step : null,
      traded, skip, late: false,
    };
  });
}

/** 纯组装（测试用）：给好各周期已收盘 K 线 */
export function computeChanSim(coin: ChanSimCoin, series: Record<"15m" | "1h" | "4h" | "1d", Candle[]>, nowMs = Date.now(), fund?: (t: number) => number): ChanSimPage {
  const t0 = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const runs = new Map<string, ChanRun>();
  const runOf = (tf: "15m" | "1h" | "4h" | "1d") => {
    let r = runs.get(tf);
    if (!r) {
      r = sightChan(series[tf], STEP[tf]);
      runs.set(tf, r);
    }
    return r;
  };
  const products: ProductView[] = [];
  const signals = {} as ChanSimPage["signals"];
  const m15 = series["15m"];
  const asOf = m15.length ? m15[m15.length - 1].t + 900 : nowSec;
  for (const p of PRODUCTS) {
    const lo = runOf(p.tf), hi = runOf(p.higher);
    const fromT = Math.min(asOf - SPAN_DAYS * DAY, p.candidate ? FORWARD_FROM : Infinity);
    const { trades, skips } = simulate(p, lo, hi, STEP[p.tf], STEP[p.higher], { fromT, fund: fund ? fundFor(STEP[p.tf], fund) : undefined });
    const windows: WindowView[] = [
      { label: "最近 7 天", acct: account(trades, asOf - 7 * DAY) },
      { label: "最近 30 天", acct: account(trades, asOf - 30 * DAY) },
      { label: "最近 90 天", acct: account(trades, asOf - SPAN_DAYS * DAY) },
    ];
    if (p.candidate) windows.push({ label: "前瞻起点以来", acct: account(trades, FORWARD_FROM) });
    products.push({ product: p, facts: CHANSIM_FACTS[p.id], windows, trades: [...trades].reverse().slice(0, 30), open: trades.find((t) => t.open) ?? null });
    const skipMap = new Map(skips.map((s) => [s.sighting, s.why] as const));
    signals[p.tf] = buildSignals(lo, STEP[p.tf], p, trades, skipMap);
  }
  return {
    coin, asOf, price: m15.length ? m15[m15.length - 1].c : NaN, products, signals,
    rules: CHANSIM_RULES, forwardFrom: FORWARD_FROM, computedAt: nowMs, ms: Date.now() - t0,
  };
}

const g = globalThis as unknown as { __slChanSim?: Map<string, ChanSimPage>; __slChanSimPending?: Map<string, Promise<ChanSimPage>> };
const cache = (g.__slChanSim ??= new Map());
const pending = (g.__slChanSimPending ??= new Map());

async function refresh(coin: ChanSimCoin): Promise<ChanSimPage> {
  const running = pending.get(coin);
  if (running) return running;
  const p = (async () => {
    const nowMs = Date.now(), nowSec = Math.floor(nowMs / 1000);
    const tfs = ["15m", "1h", "4h", "1d"] as const;
    // 让本地 K 线跟上最新；交易所连不上时用本地已有的
    await Promise.all(tfs.map((tf) => getKlines(coin, tf).catch((e) => logger.warn("datasource", `缠论模拟取 K 线失败：${coin} ${tf}`, { error: (e as Error).message }))));
    const series = {} as Record<(typeof tfs)[number], Candle[]>;
    for (const tf of tfs) series[tf] = closedOnly(readStored(coin, tf, PRIMARY_SOURCE, need(tf, nowSec)), STEP[tf], nowSec);
    const days = Math.ceil((nowSec - Math.min(nowSec - SPAN_DAYS * DAY, FORWARD_FROM)) / DAY) + 30;
    const page = computeChanSim(coin, series, nowMs, fundOf(coin, nowSec, days));
    cache.set(coin, page);
    return page;
  })();
  pending.set(coin, p);
  try {
    return await p;
  } finally {
    pending.delete(coin);
  }
}

/** 页面接口：缓存到下一根 15 分钟收盘（收盘后 20 秒内仍用旧的，等 K 线入库） */
export async function getChanSim(coin: ChanSimCoin, nowMs = Date.now()): Promise<ChanSimPage> {
  const hit = cache.get(coin);
  const lastClose = Math.floor((nowMs / 1000 - 20) / 900) * 900;
  if (hit && (hit.asOf >= lastClose || nowMs - hit.computedAt < 60_000)) return hit;
  return refresh(coin);
}
