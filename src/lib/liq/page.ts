import type { Candle } from "../types.ts";
import { getKlines, PRIMARY_SOURCE, readStored } from "../data/klines.ts";
import { LIQ_COINS, OI_NEED_DAYS, ordersSince, readOi, readOrders } from "../data/liq.ts";
import { logger } from "../server/log.ts";
import { runLiqMap, LIQ_RULES } from "./engine.ts";
import { buildLiqView, type LiqView } from "./view.ts";

/**
 * 清算地图的服务端组装：读本地 5 分钟 K 线（主来源）和 5 分钟持仓量，跑估算引擎，拼页面要的数字。
 * 每根 5 分钟收盘后后台算一次（liqjob.ts），页面请求读缓存；没有缓存时现算，同一个币同时只算一次。
 */

const BAR = 300;
const DAY = 86400;
const CHANGE_HOURS = [2, 24];

/**
 * 统计窗口：只算这段时间里新开的仓位（更早的当作已经过期），真实爆仓也看这段。
 * 回放 = 窗口 + 1 天（24 小时前那份快照也有满一个窗口）；热力图 30 天每 4 小时一列。
 * 引擎用堆和整侧比例，30 天一份约 0.1 秒，三档都每根 5 分钟算一次。
 */
export const LIQ_WINDOWS = {
  "24h": { label: "24 小时", hours: 24, heatDays: 1, heatStepSec: 3600 },
  "7d": { label: "7 天", hours: 168, heatDays: 7, heatStepSec: 3600 },
  "30d": { label: "30 天", hours: 720, heatDays: 30, heatStepSec: 4 * 3600 },
} as const;
export type LiqWindow = keyof typeof LIQ_WINDOWS;
export const DEFAULT_WINDOW: LiqWindow = "7d";
export const isLiqWindow = (w: string): w is LiqWindow => Object.prototype.hasOwnProperty.call(LIQ_WINDOWS, w);
const replaySec = (w: LiqWindow) => LIQ_WINDOWS[w].hours * 3600 + DAY;
/** 读多少根本地 5 分钟 K 线 */
export const barsNeeded = (w: LiqWindow) => Math.ceil(replaySec(w) / BAR) + 24;

export type LiqCoin = (typeof LIQ_COINS)[number];
export const isLiqCoin = (c: string): c is LiqCoin => (LIQ_COINS as readonly string[]).includes(c);

export interface LiqPage extends LiqView {
  window: LiqWindow;
  windowLabel: string;
  /** 窗口里持仓量实际覆盖了多少天（不够一个窗口时页面提示） */
  oiDays: number;
  /** 算这一份的时刻（毫秒） */
  computedAt: number;
  /** 最新一行持仓量的时刻 */
  oiLast: number | null;
  /** 页面上能不能看：持仓量覆盖不到 1 天时为 false */
  ready: boolean;
  ms: number;
}

/** 5 分钟 K 线 → 每 stepSec 的收盘（热力图叠的价格线） */
export function hourlyCloses(bars: Candle[], fromSec: number, stepSec = 3600): { t: number; c: number }[] {
  const out: { t: number; c: number }[] = [];
  for (const b of bars) {
    const close = b.t + BAR;
    if (close > fromSec && close % stepSec === 0) out.push({ t: close, c: b.c });
  }
  return out;
}

export function computeLiq(coin: LiqCoin, bars: Candle[], nowMs = Date.now(), window: LiqWindow = DEFAULT_WINDOW): LiqPage {
  const t0 = Date.now();
  const w = LIQ_WINDOWS[window];
  const heatDays = w.heatDays;
  const nowSec = Math.floor(nowMs / 1000);
  const closed = bars.filter((b) => b.t + BAR <= nowSec);
  const end = closed.length ? closed[closed.length - 1].t + BAR : nowSec;
  const win = closed.filter((b) => b.t >= end - replaySec(window));
  const oi = win.length ? readOi(coin, win[0].t) : [];
  const map = runLiqMap(coin, win, oi, {
    rules: { ...LIQ_RULES, windowSec: w.hours * 3600 },
    snapAt: CHANGE_HOURS.map((h) => end - h * 3600),
    sweepFrom: end - DAY,
    sweptSince: end - CHANGE_HOURS[0] * 3600,
    heatFrom: end - heatDays * DAY,
    heatStepSec: w.heatStepSec,
  });
  const since = ordersSince();
  const view = buildLiqView({
    map,
    changeHours: CHANGE_HOURS,
    sweptHours: CHANGE_HOURS[0],
    orders: readOrders(coin, nowMs - Math.max(24, w.hours) * 3600_000),
    ordersSince: since,
    nowMs,
    ladderPct: 10,
    heatPrice: hourlyCloses(win, end - heatDays * DAY, w.heatStepSec),
    windowHours: w.hours,
  });
  const oiLast = oi.length ? oi[oi.length - 1].t : null;
  // 持仓量在最后一段，窗口里有多少天就是多少天（回放多出的 1 天不算）
  const oiDays = Math.round(Math.min(w.hours / 24, (map.coverage.withOi * BAR) / DAY) * 10) / 10;
  return { ...view, window, windowLabel: w.label, oiDays, computedAt: nowMs, oiLast, ready: map.coverage.withOi >= 288, ms: Date.now() - t0 };
}

const g = globalThis as unknown as { __slLiq?: Map<string, LiqPage>; __slLiqPending?: Map<string, Promise<LiqPage>> };
const cache = (g.__slLiq ??= new Map());
const pending = (g.__slLiqPending ??= new Map());

const keyOf = (coin: LiqCoin, w: LiqWindow) => `${coin}|${w}`;

/** 读本地 K 线并算一份，放进缓存（后台任务和没有缓存的请求用） */
export async function refreshLiq(coin: LiqCoin, window: LiqWindow = DEFAULT_WINDOW, opts: { fetch?: boolean } = {}): Promise<LiqPage> {
  const key = keyOf(coin, window);
  const running = pending.get(key);
  if (running) return running;
  const p = (async () => {
    // 让本地 5 分钟 K 线跟上最新（只拉最新约 100 根）；交易所连不上时用本地已有的
    if (opts.fetch !== false) await getKlines(coin, "5m").catch((e) => logger.warn("datasource", `清算地图取 5 分钟 K 线失败：${coin}`, { error: (e as Error).message }));
    const bars = readStored(coin, "5m", PRIMARY_SOURCE, barsNeeded(window));
    const page = computeLiq(coin, bars, Date.now(), window);
    cache.set(key, page);
    return page;
  })();
  pending.set(key, p);
  try {
    return await p;
  } finally {
    pending.delete(key);
  }
}

/** 缓存够不够新：有最新收盘那根，或者 1 分钟内刚算过 */
export function liqFresh(coin: LiqCoin, window: LiqWindow, nowMs = Date.now()): boolean {
  const hit = cache.get(keyOf(coin, window));
  if (!hit) return false;
  const lastClose = Math.floor(nowMs / 1000 / BAR) * BAR;
  return hit.asOf >= lastClose || nowMs - hit.computedAt < 60_000;
}

/** 页面接口：缓存够新就直接用 */
export async function getLiq(coin: LiqCoin, window: LiqWindow = DEFAULT_WINDOW, nowMs = Date.now()): Promise<LiqPage> {
  const hit = cache.get(keyOf(coin, window));
  if (hit && liqFresh(coin, window, nowMs)) return hit;
  return refreshLiq(coin, window);
}

export { LIQ_RULES, OI_NEED_DAYS };
