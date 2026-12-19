import { getDb } from "../server/db.ts";
import { logger } from "../server/log.ts";
import { raiseAlert } from "../server/alert.ts";
import { getState, setState } from "../server/settings.ts";
import { getJson, PRIMARY_SOURCE } from "./klines.ts";
import { fetchArchive } from "./archive.ts";
import type { OiPoint } from "../liq/engine.ts";
import type { RealOrder, Side } from "../liq/view.ts";

/**
 * 清算地图的数据：
 * - 每 5 分钟的持仓量（`liq_oi`）：Binance `/futures/data/openInterestHist?period=5m`（只给最近 30 天），
 *   更早的（30 天窗口要 31 天）和连不上时，用公开归档 data.binance.vision 的每日 metrics（5 分钟一行，晚一两天）补；只留 `OI_KEEP_DAYS`。
 * - 真实爆仓单（`liq_orders`）：Binance 公开的全市场强平推送 `!forceOrder@arr`，只存 `LIQ_COINS`。
 *   交易所每个合约每秒只推最新一笔，所以是下限。常驻网站进程，消息很少（BTC / ETH 一天几百到几千条）。
 */

export const LIQ_COINS = ["BTC", "ETH"] as const;
const FAPI = "https://fapi.binance.com";
const BAR = 300;
const DAY = 86400;
/** 持仓量留 40 天：最长的 30 天窗口 + 24 小时变化的起点，再留几天余量 */
export const OI_KEEP_DAYS = 40;
/** 真实爆仓单留 30 天（用户 2026-12-19 定），每天清理 */
export const ORDERS_KEEP_DAYS = 30;
/** 引擎要 30 天窗口 + 24 小时变化的起点 */
export const OI_NEED_DAYS = 31;

export function readOi(coin: string, fromSec: number): OiPoint[] {
  return getDb().prepare("SELECT t, oi FROM liq_oi WHERE coin = ? AND t >= ? ORDER BY t").all(coin, fromSec) as OiPoint[];
}

export function storeOi(coin: string, rows: OiPoint[]): number {
  const d = getDb();
  const ins = d.prepare("INSERT OR REPLACE INTO liq_oi (coin, t, oi) VALUES (?, ?, ?)");
  let n = 0;
  d.transaction(() => {
    for (const r of rows)
      if (r.oi > 0 && Number.isFinite(r.t)) {
        ins.run(coin, Math.round(r.t / BAR) * BAR, r.oi);
        n++;
      }
  })();
  return n;
}

/** 每日 metrics 文件 → 5 分钟持仓量（create_time, symbol, sum_open_interest, …） */
export function parseMetricsOi(csv: string): OiPoint[] {
  const out: OiPoint[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const f = line.split(",");
    const t = Date.parse(`${f[0]?.replace(" ", "T")}Z`) / 1000;
    const oi = Number(f[2]);
    if (Number.isFinite(t) && oi > 0) out.push({ t: Math.round(t / BAR) * BAR, oi });
  }
  return out;
}

export interface OiSyncResult {
  coin: string;
  requests: number;
  rows: number;
  last: number | null;
  error?: string;
}

/** 从交易所补到最新：从本地最后一行（或 OI_NEED_DAYS 天前）起，一页 500 行 */
export async function syncOiLive(coin: string, nowSec = Date.now() / 1000): Promise<OiSyncResult> {
  const d = getDb();
  const last = (d.prepare("SELECT MAX(t) t FROM liq_oi WHERE coin = ?").get(coin) as { t: number | null }).t;
  const start = last != null ? last + BAR : Math.floor((nowSec - OI_NEED_DAYS * DAY) / BAR) * BAR;
  // 交易所只给最近 30 天
  let from = Math.max(start, Math.floor((nowSec - 29 * DAY) / BAR) * BAR);
  const r: OiSyncResult = { coin, requests: 0, rows: 0, last };
  try {
    for (let k = 0; k < 20 && from < nowSec - BAR; k++) {
      r.requests++;
      const rows = (await getJson(PRIMARY_SOURCE, `${FAPI}/futures/data/openInterestHist?symbol=${coin}USDT&period=5m&limit=500&startTime=${from * 1000}`)) as {
        sumOpenInterest: string;
        timestamp: number;
      }[];
      if (!Array.isArray(rows) || !rows.length) break;
      const pts = rows.map((x) => ({ t: Math.round(Number(x.timestamp) / 1000 / BAR) * BAR, oi: Number(x.sumOpenInterest) }));
      r.rows += storeOi(coin, pts);
      const maxT = Math.max(...pts.map((p) => p.t));
      r.last = maxT;
      if (maxT < from || rows.length < 500) break;
      from = maxT + BAR;
    }
  } catch (e) {
    r.error = (e as Error).message;
  }
  return r;
}

/** 用公开归档补最近 `days` 天里缺的（交易所只给 30 天，更早的靠它；交易所连不上时也用它；归档晚一两天）。已满的天不请求 */
export async function fillOiFromArchive(coin: string, days = OI_NEED_DAYS, nowSec = Date.now() / 1000): Promise<OiSyncResult> {
  const d = getDb();
  const count = d.prepare("SELECT COUNT(*) n FROM liq_oi WHERE coin = ? AND t >= ? AND t < ?");
  const r: OiSyncResult = { coin, requests: 0, rows: 0, last: null };
  try {
    for (let k = days; k >= 1; k--) {
      const day0 = Math.floor(nowSec / DAY) * DAY - k * DAY;
      if ((count.get(coin, day0, day0 + DAY) as { n: number }).n >= 280) continue;
      const date = new Date(day0 * 1000).toISOString().slice(0, 10);
      r.requests++;
      const csv = await fetchArchive(`daily/metrics/${coin}USDT/${coin}USDT-metrics-${date}.zip`);
      if (csv == null) continue;
      r.rows += storeOi(coin, parseMetricsOi(csv));
    }
  } catch (e) {
    r.error = (e as Error).message;
  }
  r.last = (d.prepare("SELECT MAX(t) t FROM liq_oi WHERE coin = ?").get(coin) as { t: number | null }).t;
  return r;
}

export function oiCoverage(coin: string) {
  return getDb().prepare("SELECT MIN(t) first, MAX(t) last, COUNT(*) n FROM liq_oi WHERE coin = ?").get(coin) as { first: number | null; last: number | null; n: number };
}

export function readOrders(coin: string, fromMs: number): RealOrder[] {
  return getDb().prepare("SELECT t, side, price, usd FROM liq_orders WHERE coin = ? AND t >= ? ORDER BY t").all(coin, fromMs) as RealOrder[];
}

/** 最早一条真实爆仓的时刻（毫秒）：页面写“从什么时候开始采集” */
export function ordersSince(): number | null {
  const v = Number(getState("liq.ordersSince") || 0);
  return v > 0 ? v : null;
}

export function pruneLiq(nowSec = Date.now() / 1000) {
  const d = getDb();
  const a = d.prepare("DELETE FROM liq_oi WHERE t < ?").run(nowSec - OI_KEEP_DAYS * DAY).changes;
  const b = d.prepare("DELETE FROM liq_orders WHERE t < ?").run((nowSec - ORDERS_KEEP_DAYS * DAY) * 1000).changes;
  return { oi: a, orders: b };
}

/** 一条强平推送 → 爆仓单；不是 LIQ_COINS 的、字段不对的返回 null。SELL = 多头被强平（交易所替他卖），BUY = 空头 */
export function parseForceOrder(msg: unknown): (RealOrder & { coin: string; qty: number }) | null {
  const o = (msg as { o?: Record<string, unknown> })?.o;
  if (!o || typeof o.s !== "string" || !o.s.endsWith("USDT")) return null;
  const coin = o.s.slice(0, -4);
  if (!(LIQ_COINS as readonly string[]).includes(coin)) return null;
  const qty = Number(o.z ?? o.q);
  const price = Number(o.ap) > 0 ? Number(o.ap) : Number(o.p);
  const t = Number(o.T);
  const side: Side | null = o.S === "SELL" ? "long" : o.S === "BUY" ? "short" : null;
  if (!side || !(qty > 0) || !(price > 0) || !(t > 0)) return null;
  return { coin, t, side, price, qty, usd: qty * price };
}

// ---- 真实爆仓采集（WebSocket） ----

const WS_URLS = ["wss://fstream.binance.com/market/ws/!forceOrder@arr", "wss://fstream.binance.com/ws/!forceOrder@arr"];
/** 全市场一起推，几分钟没有一条就说明这条路由不对或断了 */
const SILENT_MS = 10 * 60_000;

export interface FeedStatus {
  connected: boolean;
  since: number | null;
  lastMsgAt: number | null;
  stored: number;
  reconnects: number;
  lastError: string | null;
}

const g = globalThis as unknown as { __slLiqFeed?: { ws: WebSocket | null; urlIndex: number; timer: NodeJS.Timeout | null; status: FeedStatus; stopped: boolean } };

export function liqFeedStatus(): FeedStatus | null {
  return g.__slLiqFeed?.status ?? null;
}

export function startLiqFeed() {
  if (g.__slLiqFeed) return;
  const f = { ws: null as WebSocket | null, urlIndex: 0, timer: null as NodeJS.Timeout | null, stopped: false, status: { connected: false, since: null, lastMsgAt: null, stored: 0, reconnects: 0, lastError: null } as FeedStatus };
  g.__slLiqFeed = f;
  const ins = getDb().prepare("INSERT INTO liq_orders (coin, t, side, price, qty, usd) VALUES (?, ?, ?, ?, ?, ?)");
  const connect = () => {
    if (f.stopped) return;
    const url = WS_URLS[f.urlIndex % WS_URLS.length];
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      f.status.lastError = (e as Error).message;
      setTimeout(connect, 30_000);
      return;
    }
    f.ws = ws;
    ws.onopen = () => {
      f.status.connected = true;
      f.status.since = Date.now();
      f.status.lastError = null;
      logger.info("datasource", "真实爆仓采集已连接", { url });
    };
    ws.onmessage = (m) => {
      f.status.lastMsgAt = Date.now();
      try {
        const body = JSON.parse(String(m.data)) as unknown;
        for (const x of Array.isArray(body) ? body : [body]) {
          const o = parseForceOrder(x);
          if (!o) continue;
          ins.run(o.coin, o.t, o.side, o.price, o.qty, o.usd);
          f.status.stored++;
          if (!ordersSince()) setState("liq.ordersSince", String(o.t));
        }
      } catch {
        // 坏的一帧：跳过
      }
    };
    ws.onerror = (e) => {
      f.status.lastError = (e as unknown as { message?: string }).message ?? "连接错误";
    };
    ws.onclose = () => {
      f.status.connected = false;
      f.ws = null;
      if (f.stopped) return;
      f.status.reconnects++;
      if (!f.status.lastMsgAt || Date.now() - f.status.lastMsgAt > SILENT_MS) f.urlIndex++;
      if (f.status.reconnects % 20 === 0) raiseAlert("datasource", "真实爆仓采集反复断开", { 次数: f.status.reconnects, 错误: f.status.lastError });
      setTimeout(connect, Math.min(60_000, 2_000 * Math.min(30, f.status.reconnects)));
    };
  };
  connect();
  f.timer = setInterval(() => {
    const ref = f.status.lastMsgAt ?? f.status.since;
    if (f.ws && ref && Date.now() - ref > SILENT_MS) f.ws.close();
  }, 60_000);
  f.timer.unref?.();
}

export function stopLiqFeed() {
  const f = g.__slLiqFeed;
  if (!f) return;
  f.stopped = true;
  if (f.timer) clearInterval(f.timer);
  f.ws?.close();
  g.__slLiqFeed = undefined;
}
