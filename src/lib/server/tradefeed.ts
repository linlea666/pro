import { logger } from "./log.ts";
import { raiseAlert } from "./alert.ts";
import { setState } from "./settings.ts";
import { recordSource } from "./health.ts";
import { addTrade, completeness, lastStoredFp, parseApiTrade, storeFp, type AggTrade, type Fp5 } from "../data/footprint.ts";
import { FP_BUCKET } from "../range/rules.ts";
import type { FeedStatus } from "../range/view.ts";

/**
 * 逐笔采集（震荡智能的足迹）：币安永续 aggTrade WebSocket，内存里只累加没收盘的 5 分钟分档，每根收盘约 5 秒后
 * 落库；id 跳号时用 REST `/fapi/v1/aggTrades?fromId=` 补（只补 30 分钟以内的缺口，更长的等第二天的归档复核），
 * 补不上的根标 partial。币安 2025 年起行情流走 /market 路由（旧的 /ws 路由连上也没有消息，2026-11-28 实测）。
 *
 * 资源：每秒几十到几百条消息，只 JSON.parse + 累加；进程 RSS 超过 `RSS_LIMIT_MB` 就停采集（降级），K 线基线照算。
 */

const WS_URLS = (coin: string) => [`wss://fstream.binance.com/market/ws/${coin.toLowerCase()}usdt@aggTrade`, `wss://fstream.binance.com/ws/${coin.toLowerCase()}usdt@aggTrade`];
const REST = "https://fapi.binance.com/fapi/v1/aggTrades";
const BAR = 300;
/** 收盘后多久落库（迟到的消息和补缺都在这之前到） */
const SETTLE_MS = 5_000;
/** 补缺最多等这么久，之后照样落库（标 partial） */
const FILL_GRACE_MS = 60_000;
const MAX_FILL_TRADES = 60_000;
/**
 * 进程 RSS 连续超过这么多 MB 达 `RSS_OVER_SEC` 秒才停采集，停后 `RSS_PAUSE_MS` 内不重连。
 * 2026-11-30 由 600 MB 改：网站进程 heap 上限 700 MB，平时 RSS 420–620 MB，整点任务和重算时一瞬间过 600，
 * 原来每小时停一次、下一分钟又被 rangejob 拉起，还每小时发一封告警（数据没缺，REST 补上了）。
 */
const RSS_LIMIT_MB = 900;
const RSS_OVER_SEC = 60;
const RSS_PAUSE_MS = 15 * 60_000;
/** 没有消息超过这么久就重连 */
const SILENT_MS = 90_000;

interface Feed {
  coin: string;
  width: number;
  ws: WebSocket | null;
  bars: Map<number, Fp5>;
  seen: Set<number>;
  /** 最近一根已落库的 lastId */
  storedLastId: number | null;
  /** 收到的最大 id */
  maxId: number | null;
  filling: Promise<void> | null;
  fillStartedAt: number | null;
  timer: NodeJS.Timeout | null;
  stopped: boolean;
  urlIndex: number;
  /** 采集开始的时刻（毫秒） */
  startedAt: number;
  status: FeedStatus;
}

const g = globalThis as unknown as { __slTradeFeed?: Record<string, FeedStatus>; __slFeeds?: Record<string, Feed>; __slFeedPause?: Record<string, number> };

function publish(f: Feed) {
  g.__slTradeFeed = { ...(g.__slTradeFeed ?? {}), [f.coin]: f.status };
}

async function restPage(coin: string, fromId: number): Promise<{ trades: AggTrade[]; weight: number }> {
  const t0 = Date.now();
  const res = await fetch(`${REST}?symbol=${coin}USDT&fromId=${fromId}&limit=1000`, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
  const weight = Number(res.headers.get("x-mbx-used-weight-1m") ?? 0);
  if (!res.ok) {
    recordSource("binance-aggtrades", false, Date.now() - t0, `HTTP ${res.status}`);
    throw new Error(`aggTrades HTTP ${res.status}`);
  }
  recordSource("binance-aggtrades", true, Date.now() - t0);
  const rows = (await res.json()) as Record<string, unknown>[];
  return { trades: rows.map(parseApiTrade).filter((x): x is AggTrade => !!x), weight };
}

/** 补 [from, to] 这段 id；权重用到一半以上就慢下来 */
async function fill(f: Feed, from: number, to: number) {
  if (to - from + 1 > MAX_FILL_TRADES) {
    f.status.gapsOpen++;
    logger.warn("datasource", `逐笔缺口太长，不用 REST 补（等归档复核）：${f.coin}`, { from, to, n: to - from + 1 });
    return;
  }
  let next = from;
  try {
    while (next <= to && !f.stopped) {
      const { trades, weight } = await restPage(f.coin, next);
      if (!trades.length) break;
      for (const tr of trades) {
        if (tr.id > to) break;
        if (f.storedLastId !== null && tr.id <= f.storedLastId) continue;
        addTrade(f.bars, tr, f.width, f.seen);
      }
      next = trades[trades.length - 1].id + 1;
      await new Promise((r) => setTimeout(r, weight > 1200 ? 3000 : 1000));
    }
    if (next > to) f.status.gapsFilled++;
    else f.status.gapsOpen++;
  } catch (e) {
    f.status.gapsOpen++;
    f.status.lastError = `补缺失败：${(e as Error).message}`;
    logger.warn("datasource", `逐笔补缺失败：${f.coin}`, { from, to, error: (e as Error).message });
  }
}

function startFill(f: Feed, from: number, to: number) {
  const prev = f.filling ?? Promise.resolve();
  f.fillStartedAt = Date.now();
  f.filling = prev.then(() => fill(f, from, to)).finally(() => {
    f.filling = null;
    f.fillStartedAt = null;
  });
}

function onTrade(f: Feed, tr: AggTrade) {
  f.status.msgs++;
  f.status.lastMsgAt = Date.now();
  if (f.storedLastId !== null && tr.id <= f.storedLastId) return;
  if (f.maxId !== null && tr.id > f.maxId + 1) startFill(f, f.maxId + 1, tr.id - 1);
  if (f.maxId === null && f.storedLastId !== null && tr.id > f.storedLastId + 1) {
    // 重启后：接上一次落库的位置（只补近 30 分钟内的）
    const last = lastStoredFp(f.coin);
    if (last && Date.now() / 1000 - (last.t + BAR) < 1800) startFill(f, f.storedLastId + 1, tr.id - 1);
  }
  addTrade(f.bars, tr, f.width, f.seen);
  if (f.maxId === null || tr.id > f.maxId) f.maxId = tr.id;
}

/**
 * 收盘满 SETTLE_MS 的根落库；正在补缺时最多等 FILL_GRACE_MS。和前一根首尾相接（前一根就是上一个 5 分钟）才检查边界 id；
 * 没有前一根、采集又是在这根开盘之后才开始的，这根算 partial（前面缺的就是缺）。
 */
function finalize(f: Feed, nowMs = Date.now()) {
  const due = [...f.bars.values()].filter((b) => (b.t + BAR) * 1000 + SETTLE_MS <= nowMs).sort((a, b) => a.t - b.t);
  if (!due.length) return;
  if (f.filling && f.fillStartedAt && nowMs - f.fillStartedAt < FILL_GRACE_MS) return;
  const lastRow = lastStoredFp(f.coin);
  let prev = lastRow && lastRow.lastId !== null ? { t: lastRow.t, lastId: lastRow.lastId } : null;
  const statuses = due.map((b) => {
    const adjacent = prev !== null && prev.t + BAR === b.t;
    let st = completeness(b, adjacent ? prev!.lastId : null);
    if (!adjacent && f.startedAt > b.t * 1000) st = { status: "partial", reason: "采集从这根中途开始", gaps: st.gaps };
    prev = { t: b.t, lastId: b.lastId };
    return st;
  });
  storeFp(f.coin, due, "ws", (_b, i) => statuses[i]);
  for (const b of due) {
    f.bars.delete(b.t);
    for (let id = b.firstId; id <= b.lastId; id++) f.seen.delete(id);
  }
  f.storedLastId = due[due.length - 1].lastId;
}

function connect(f: Feed) {
  if (f.stopped) return;
  const url = WS_URLS(f.coin)[f.urlIndex % 2];
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    f.status.lastError = (e as Error).message;
    setTimeout(() => connect(f), 10_000);
    return;
  }
  f.ws = ws;
  ws.onopen = () => {
    f.status.connected = true;
    f.status.since = Date.now();
    f.status.lastError = null;
    logger.info("datasource", `逐笔采集已连接：${f.coin}`, { url });
  };
  ws.onmessage = (m) => {
    try {
      const d = JSON.parse(String(m.data)) as Record<string, unknown>;
      const tr = parseApiTrade(d);
      if (tr) onTrade(f, tr);
    } catch {
      // a malformed frame: skip it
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
    // 连上了却一直没消息的那个路由：换另一个
    if (!f.status.lastMsgAt || Date.now() - f.status.lastMsgAt > SILENT_MS) f.urlIndex++;
    const wait = Math.min(60_000, 2_000 * Math.min(30, f.status.reconnects));
    if (f.status.reconnects % 10 === 0) raiseAlert("datasource", `逐笔采集反复断开：${f.coin}`, { 次数: f.status.reconnects, 错误: f.status.lastError });
    setTimeout(() => connect(f), wait);
  };
}

export function startTradeFeed(coin: string) {
  g.__slFeeds ??= {};
  if (g.__slFeeds[coin] || !FP_BUCKET[coin]) return;
  if ((g.__slFeedPause?.[coin] ?? 0) > Date.now()) return;
  const last = lastStoredFp(coin);
  const f: Feed = {
    coin,
    width: FP_BUCKET[coin],
    ws: null,
    bars: new Map(),
    seen: new Set(),
    storedLastId: last?.lastId ?? null,
    maxId: null,
    filling: null,
    fillStartedAt: null,
    timer: null,
    stopped: false,
    urlIndex: 0,
    startedAt: Date.now(),
    status: { connected: false, since: null, lastMsgAt: null, msgs: 0, reconnects: 0, gapsFilled: 0, gapsOpen: 0, lastError: null, degraded: null },
  };
  g.__slFeeds[coin] = f;
  connect(f);
  let tick = 0;
  let over = 0;
  f.timer = setInterval(() => {
    try {
      finalize(f);
      if (f.ws && f.status.lastMsgAt && Date.now() - f.status.lastMsgAt > SILENT_MS) f.ws.close();
      const rss = process.memoryUsage().rss / 1048576;
      over = rss > RSS_LIMIT_MB ? over + 1 : 0;
      if (over >= RSS_OVER_SEC) {
        f.status.degraded = `进程内存 ${Math.round(rss)} MB 连续 ${RSS_OVER_SEC} 秒超过 ${RSS_LIMIT_MB} MB，停采集 ${RSS_PAUSE_MS / 60_000} 分钟`;
        (g.__slFeedPause ??= {})[coin] = Date.now() + RSS_PAUSE_MS;
        logger.error("system", "逐笔采集因内存降级", { coin, rssMB: Math.round(rss) });
        raiseAlert("job", "逐笔采集因内存降级", { 币: coin, 内存: `${Math.round(rss)} MB` });
        stopTradeFeed(coin);
        return;
      }
      if (++tick % 60 === 0) setState(`range.feed.${coin}`, JSON.stringify(f.status));
      publish(f);
    } catch (e) {
      logger.error("datasource", "逐笔采集落库失败", { coin, error: e });
    }
  }, 1000);
  f.timer.unref?.();
  publish(f);
}

export function stopTradeFeed(coin: string) {
  const f = g.__slFeeds?.[coin];
  if (!f) return;
  f.stopped = true;
  if (f.timer) clearInterval(f.timer);
  try {
    f.ws?.close();
  } catch {}
  f.status.connected = false;
  publish(f);
  setState(`range.feed.${coin}`, JSON.stringify(f.status));
  delete g.__slFeeds![coin];
}

/** 测试用：不连网，直接喂消息、推进时钟 */
export const __feedForTest = { onTrade, finalize };
export type { Feed };
