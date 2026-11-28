import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { nextClose } from "../bars.ts";
import { getDb } from "../server/db.ts";
import { getSetting, getState } from "../server/settings.ts";
import { getKlines, PRIMARY_SOURCE } from "../data/klines.ts";
import { footprintCoverage, fpLookup, readFpBars } from "../data/footprint.ts";
import { fundingHistory, openInterestSeries } from "../data/perp.ts";
import { MODEL_IDS, MODEL_NAME, FP_MODELS, type RangeSnap } from "./engine.ts";
import { currentLineage, rangeMeta, readBoxes, readEvents, readSnapshot, RANGE_COINS, RANGE_TFS, type StoredBox, type StoredEvent } from "./live.ts";
import { FP_BUCKET, RANGE_RULES } from "./rules.ts";

/**
 * 震荡智能接口的返回结构（PRD §8）。只读：数据都来自 rangejob 落库的结果，接口不另算引擎；
 * 现价和正在走的那根只作显示（不进引擎），失败时标 missing，不填 0。
 */

export type Quality = "valid" | "partial" | "missing" | "stale" | "unsupported" | "estimated";

export interface FeedStatus {
  connected: boolean;
  since: number | null;
  lastMsgAt: number | null;
  msgs: number;
  reconnects: number;
  gapsFilled: number;
  gapsOpen: number;
  lastError: string | null;
  degraded: string | null;
}

export function feedStatus(coin: string): FeedStatus | null {
  if (!FP_BUCKET[coin]) return null;
  const g = globalThis as { __slTradeFeed?: Record<string, FeedStatus> };
  const live = g.__slTradeFeed?.[coin];
  if (live) return live;
  const raw = getState(`range.feed.${coin}`);
  try {
    return raw ? (JSON.parse(raw) as FeedStatus) : null;
  } catch {
    return null;
  }
}

export interface RangeStateView {
  scope: { venue: "Binance"; instrument: string; marketType: "linear_perp"; interval: Timeframe; aggregation: "single"; coin: string };
  algorithmVersion: string;
  configHash: string;
  dataVersion: string | null;
  lineage: string | null;
  enabled: boolean;
  asOf: string;
  /** 最后一根已确认收盘 K 线的开盘时刻（秒） */
  lastConfirmedBar: number | null;
  lastConfirmedClose: number | null;
  nextClose: number;
  /** 后台算到哪了：落后几根（后台没开 / 卡住时页面要说） */
  behindBars: number | null;
  live: { price: number | null; at: number | null; status: Quality; source: string | null; forming: Candle | null };
  confirmed: RangeSnap | null;
  quality: {
    status: Quality;
    footprint: { supported: boolean; status: Quality; boxCoverage: number | null; lastBarUsable: boolean | null; volMatch: number | null; valid100: number | null; first: number | null; last: number | null; bucket: number | null; feed: FeedStatus | null };
    tbv: { status: Quality; boxCoverage: number | null };
    oi: { status: Quality; last: number | null };
    funding: { status: Quality; last: number | null };
    liquidations: { status: Quality };
    orderbook: { status: Quality };
    notes: string[];
  };
  mtf: { tf: Timeframe; t: number | null; active: boolean; zone: string | null; stage: string | null; stageT: string | null; dir: number | null; dirT: number | null; hi: number | null; lo: number | null }[];
  events: StoredEvent[];
  models: { id: string; name: string; needsFootprint: boolean }[];
  rules: Pick<typeof RANGE_RULES, "n" | "atrN" | "sens" | "detector" | "forecastN" | "jointCut" | "persistN" | "neutral" | "rows" | "edge" | "followN" | "retestAtr" | "confirmBuffer" | "stopAtr">;
  coins: string[];
  tfs: Timeframe[];
}

const asOfQuality = (lastT: number | null, closeSec: number, maxAgeSec: number): Quality => (lastT == null ? "missing" : closeSec - lastT > maxAgeSec ? "stale" : "valid");

export async function rangeState(coin: string, tf: Timeframe): Promise<RangeStateView> {
  const nowSec = Math.floor(Date.now() / 1000);
  const sec = TF_SECONDS[tf];
  const lin = currentLineage(coin, tf);
  const snap = lin ? readSnapshot(lin.lineage) : null;
  const lastT = lin && lin.lastT >= lin.anchorT ? lin.lastT : null;
  const expectLast = Math.floor(nowSec / sec) * sec - sec;
  const behindBars = lastT == null ? null : Math.max(0, Math.round((expectLast - lastT) / sec));

  // 现价：5 分钟 K 线最新价（只显示）；正在走的那根只在主数据源时给
  let live: RangeStateView["live"] = { price: null, at: null, status: "missing", source: null, forming: null };
  try {
    const [m5, cur] = await Promise.all([getKlines(coin, "5m", 3), getKlines(coin, tf, 3)]);
    const last = m5.candles[m5.candles.length - 1];
    const f = cur.candles[cur.candles.length - 1];
    live = {
      price: last?.c ?? null,
      at: m5.fetchedAt,
      status: m5.source === "local" ? "stale" : "valid",
      source: m5.source === "local" ? (m5.stored ?? "local") : m5.source,
      forming: cur.source === PRIMARY_SOURCE && f && f.t + sec > nowSec ? f : null,
    };
  } catch {
    // stays missing
  }

  const closeSec = lastT != null ? lastT + sec : nowSec;
  const fpOn = !!FP_BUCKET[coin];
  const cov = fpOn ? footprintCoverage(coin) : null;
  const feed = feedStatus(coin);
  const fpStatus: Quality = !fpOn ? "unsupported" : !cov?.n ? "missing" : snap?.active && snap.coverage !== null && snap.coverage < 100 ? "partial" : snap && !snap.barUsable ? "partial" : "valid";
  const oi = openInterestSeries(coin, closeSec, closeSec - 3 * 3600);
  const oiLast = oi ? oi.t[oi.t.length - 1] : null;
  const fund = fundingHistory(coin, closeSec, 2);
  const fundLast = fund.length ? fund[fund.length - 1].t : null;
  const notes: string[] = [];
  if (!fpOn) notes.push(`${coin} 没有收逐笔成交：足迹类模型（M2–M11）和 J0 显示缺数，K 线和主动买入量（tbv）基线照常计算。`);
  else if (snap?.active && snap.coverage !== null && snap.coverage < 100) notes.push(`这个箱体只有 ${snap.coverage.toFixed(0)}% 的 K 线有完整足迹（逐笔数据从 ${cov?.first ? new Date(cov.first * 1000).toISOString().slice(0, 10) : "—"} 起），J0 要求 100%。`);
  if (feed?.degraded) notes.push(`逐笔采集已降级：${feed.degraded}`);
  if (!getSetting("range.enabled")) notes.push("后台计算没有开启（管理员在“系统设置 → 震荡智能”打开），下面是上次算到的结果。");
  else if (behindBars != null && behindBars > 1) notes.push(`后台计算落后 ${behindBars} 根，可能是行情数据没更新。`);

  const mtf: RangeStateView["mtf"] = RANGE_TFS.map((x) => {
    const l = x === tf ? lin : currentLineage(coin, x);
    const s = x === tf ? snap : l ? readSnapshot(l.lineage) : null;
    return { tf: x, t: s?.t ?? null, active: !!s?.active, zone: s?.zone ?? null, stage: s?.j0.stage ?? null, stageT: s?.j0t.stage ?? null, dir: s?.j0.frozen || null, dirT: s?.j0t.frozen || null, hi: s?.hi ?? null, lo: s?.lo ?? null };
  });

  const { n, atrN, sens, detector, forecastN, jointCut, persistN, neutral, rows, edge, followN, retestAtr, confirmBuffer, stopAtr } = RANGE_RULES;
  return {
    scope: { venue: "Binance", instrument: `${coin}USDT`, marketType: "linear_perp", interval: tf, aggregation: "single", coin },
    ...rangeMeta(),
    dataVersion: lin?.dataVersion ?? null,
    lineage: lin?.lineage ?? null,
    enabled: getSetting("range.enabled"),
    asOf: new Date().toISOString(),
    lastConfirmedBar: lastT,
    lastConfirmedClose: snap?.c ?? null,
    nextClose: nextClose(tf, nowSec),
    behindBars,
    live,
    confirmed: snap,
    quality: {
      status: !snap ? "missing" : behindBars != null && behindBars > 1 ? "stale" : fpStatus === "partial" ? "partial" : "valid",
      footprint: {
        supported: fpOn,
        status: fpStatus,
        boxCoverage: snap?.active ? snap.coverage : null,
        lastBarUsable: snap ? snap.barUsable : null,
        volMatch: snap?.volMatch ?? null,
        valid100: snap?.valid100 ?? null,
        first: cov?.first ?? null,
        last: cov?.last ?? null,
        bucket: FP_BUCKET[coin] ?? null,
        feed,
      },
      tbv: { status: snap?.active ? (snap.tbCoverage === 100 ? "valid" : "partial") : snap ? "valid" : "missing", boxCoverage: snap?.active ? snap.tbCoverage : null },
      oi: { status: asOfQuality(oiLast, closeSec, 2 * 3600), last: oiLast },
      funding: { status: asOfQuality(fundLast, closeSec, 9 * 3600), last: fundLast },
      liquidations: { status: "unsupported" },
      orderbook: { status: "unsupported" },
      notes,
    },
    mtf,
    events: lin ? readEvents(lin.lineage, { limit: 30 }) : [],
    models: MODEL_IDS.map((id) => ({ id, name: MODEL_NAME[id], needsFootprint: FP_MODELS.includes(id) })),
    rules: { n, atrN, sens, detector, forecastN, jointCut, persistN, neutral, rows, edge, followN, retestAtr, confirmBuffer, stopAtr },
    coins: RANGE_COINS,
    tfs: RANGE_TFS,
  };
}

export interface SeriesBar extends Candle {
  /** 主动买入量算的净量（tbv − 主动卖），没有 tbv 为 null */
  tDelta: number | null;
  /** 足迹净量（买 − 卖），这根足迹不完整为 null */
  fDelta: number | null;
  fStatus: "valid" | "partial" | "missing" | null;
  oi: number | null;
  funding: number | null;
}

export interface RangeSeriesView {
  coin: string;
  tf: Timeframe;
  lineage: string | null;
  bars: SeriesBar[];
  boxes: StoredBox[];
  events: StoredEvent[];
  current: RangeSnap | null;
}

/** 图表数据：最近 limit 根已收盘 K 线（来自存储的主数据源），箱体、事件和副图（主动买入量 / 足迹净量、持仓量、资金费） */
export function rangeSeries(coin: string, tf: Timeframe, limit = 300, endT?: number): RangeSeriesView {
  const sec = TF_SECONDS[tf];
  const lin = currentLineage(coin, tf);
  const end = endT ?? (lin ? lin.lastT : Math.floor(Date.now() / 1000));
  const rows = (
    getDb()
      .prepare("SELECT t, o, h, l, c, v, tbv FROM candles WHERE coin = ? AND tf = ? AND source = ? AND t <= ? ORDER BY t DESC LIMIT ?")
      .all(coin, tf, PRIMARY_SOURCE, end, Math.min(limit, 1500)) as (Candle & { tbv: number | null })[]
  ).reverse();
  if (!rows.length) return { coin, tf, lineage: lin?.lineage ?? null, bars: [], boxes: [], events: [], current: null };
  const from = rows[0].t;
  const fpOf = FP_BUCKET[coin] ? fpLookup(coin, tf, from, end + sec) : () => null;
  const oi = openInterestSeries(coin, end + sec, from - 3 * 3600);
  const fund = fundingHistory(coin, end + sec, Math.ceil((end + sec - from) / 86400) + 1);
  let oiK = 0, fK = 0;
  const bars: SeriesBar[] = rows.map((r) => {
    const close = r.t + sec;
    while (oi && oiK + 1 < oi.t.length && oi.t[oiK + 1] <= close) oiK++;
    while (fK + 1 < fund.length && fund[fK + 1].t <= close) fK++;
    const fp = fpOf(r.t);
    const oiOk = oi && oi.t[oiK] <= close && close - oi.t[oiK] <= 2 * 3600;
    const fOk = fund.length && fund[fK].t <= close && close - fund[fK].t <= 9 * 3600;
    return {
      t: r.t,
      o: r.o,
      h: r.h,
      l: r.l,
      c: r.c,
      v: r.v,
      ...(r.tbv != null ? { tbv: r.tbv } : {}),
      tDelta: r.tbv != null ? 2 * r.tbv - r.v : null,
      fDelta: fp && fp.status === "valid" ? fp.buy - fp.sell : null,
      fStatus: fp ? fp.status : null,
      oi: oiOk ? oi!.oi[oiK] : null,
      funding: fOk ? fund[fK].rate : null,
    };
  });
  return {
    coin,
    tf,
    lineage: lin?.lineage ?? null,
    bars,
    boxes: lin ? readBoxes(lin.lineage, from) : [],
    events: lin ? readEvents(lin.lineage, { from, limit: 3000 }).filter((e) => e.t <= end) : [],
    current: lin ? readSnapshot(lin.lineage, end) : null,
  };
}

/** 数据诊断：足迹覆盖和对账、采集器、各血统进度、表大小 */
export function dataHealth() {
  const d = getDb();
  const nowSec = Math.floor(Date.now() / 1000);
  const lineages = RANGE_COINS.flatMap((coin) =>
    RANGE_TFS.map((tf) => {
      const l = currentLineage(coin, tf);
      const n = l ? (d.prepare("SELECT COUNT(*) AS n FROM range_events WHERE lineage = ?").get(l.lineage) as { n: number }).n : 0;
      return { coin, tf, lineage: l?.lineage ?? null, lastT: l?.lastT ?? null, behindSec: l ? nowSec - (l.lastT + TF_SECONDS[tf]) : null, events: n, updatedAt: l?.updatedAt ?? null };
    }),
  );
  const fp = Object.keys(FP_BUCKET).map((coin) => {
    const cov = footprintCoverage(coin);
    const day = readFpBars(coin, nowSec - 86400, nowSec);
    return { coin, bucket: FP_BUCKET[coin], ...cov, last24h: { bars: day.length, valid: day.filter((b) => b.status === "valid").length, reasons: [...new Set(day.filter((b) => b.reason).map((b) => b.reason))].slice(0, 5) }, feed: feedStatus(coin), backfill: getState(`range.backfill.${coin}`) };
  });
  const tables = ["footprint_rows", "footprint_bars", "range_events", "range_snapshots", "range_boxes", "range_checkpoints", "range_state", "range_backtest_trades"].map((name) => {
    const n = (d.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
    let bytes: number | null = null;
    try {
      bytes = (d.prepare("SELECT SUM(pgsize) AS b FROM dbstat WHERE name = ?").get(name) as { b: number | null }).b;
    } catch {
      // dbstat is not compiled in everywhere
    }
    return { name, rows: n, mb: bytes != null ? Math.round((bytes / 1048576) * 10) / 10 : null };
  });
  return { enabled: getSetting("range.enabled"), ...rangeMeta(), lineages, footprint: fp, tables, keepDays: getSetting("range.fpKeepDays"), backfillDays: getSetting("range.fpBackfillDays"), rssMB: Math.round(process.memoryUsage().rss / 1048576) };
}
