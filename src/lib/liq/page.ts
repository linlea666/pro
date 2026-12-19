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
/** 回放 8 天：7 天窗口 + 24 小时前那份快照也有满 7 天 */
const REPLAY_SEC = 8 * DAY;
/** 热力图显示最近几天 */
const HEAT_DAYS = 3;
const CHANGE_HOURS = [2, 24];

export type LiqCoin = (typeof LIQ_COINS)[number];
export const isLiqCoin = (c: string): c is LiqCoin => (LIQ_COINS as readonly string[]).includes(c);

export interface LiqPage extends LiqView {
  /** 算这一份的时刻（毫秒） */
  computedAt: number;
  /** 最新一行持仓量的时刻 */
  oiLast: number | null;
  /** 页面上能不能看：持仓量覆盖不到 1 天时为 false */
  ready: boolean;
  ms: number;
}

/** 5 分钟 K 线 → 每小时收盘（热力图叠的价格线） */
export function hourlyCloses(bars: Candle[], fromSec: number): { t: number; c: number }[] {
  const out: { t: number; c: number }[] = [];
  for (const b of bars) {
    const close = b.t + BAR;
    if (close > fromSec && close % 3600 === 0) out.push({ t: close, c: b.c });
  }
  return out;
}

export function computeLiq(coin: LiqCoin, bars: Candle[], nowMs = Date.now()): LiqPage {
  const t0 = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const closed = bars.filter((b) => b.t + BAR <= nowSec);
  const end = closed.length ? closed[closed.length - 1].t + BAR : nowSec;
  const win = closed.filter((b) => b.t >= end - REPLAY_SEC);
  const oi = win.length ? readOi(coin, win[0].t) : [];
  const map = runLiqMap(coin, win, oi, {
    snapAt: CHANGE_HOURS.map((h) => end - h * 3600),
    sweepFrom: end - DAY,
    sweptSince: end - CHANGE_HOURS[0] * 3600,
    heatFrom: end - HEAT_DAYS * DAY,
  });
  const since = ordersSince();
  const view = buildLiqView({
    map,
    changeHours: CHANGE_HOURS,
    sweptHours: CHANGE_HOURS[0],
    orders: readOrders(coin, nowMs - DAY * 1000),
    ordersSince: since,
    nowMs,
    ladderPct: 10,
    heatPrice: hourlyCloses(win, end - HEAT_DAYS * DAY),
  });
  const oiLast = oi.length ? oi[oi.length - 1].t : null;
  return { ...view, computedAt: nowMs, oiLast, ready: map.coverage.withOi >= 288, ms: Date.now() - t0 };
}

const g = globalThis as unknown as { __slLiq?: Map<string, LiqPage>; __slLiqPending?: Map<string, Promise<LiqPage>> };
const cache = (g.__slLiq ??= new Map());
const pending = (g.__slLiqPending ??= new Map());

/** 读本地 K 线并算一份，放进缓存（后台任务和没有缓存的请求用） */
export async function refreshLiq(coin: LiqCoin, opts: { fetch?: boolean } = {}): Promise<LiqPage> {
  const running = pending.get(coin);
  if (running) return running;
  const p = (async () => {
    // 让本地 5 分钟 K 线跟上最新（只拉最新约 100 根）；交易所连不上时用本地已有的
    if (opts.fetch !== false) await getKlines(coin, "5m").catch((e) => logger.warn("datasource", `清算地图取 5 分钟 K 线失败：${coin}`, { error: (e as Error).message }));
    const bars = readStored(coin, "5m", PRIMARY_SOURCE, Math.ceil(REPLAY_SEC / BAR) + 24);
    const page = computeLiq(coin, bars);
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

/** 页面接口：缓存里有、并且算的时候已经有最新收盘那根，就直接用 */
export async function getLiq(coin: LiqCoin, nowMs = Date.now()): Promise<LiqPage> {
  const hit = cache.get(coin);
  const lastClose = Math.floor(nowMs / 1000 / BAR) * BAR;
  if (hit && (hit.asOf >= lastClose || nowMs - hit.computedAt < 60_000)) return hit;
  return refreshLiq(coin);
}

export { LIQ_RULES, OI_NEED_DAYS };
