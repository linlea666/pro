import zlib from "node:zlib";
import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { getDb } from "../server/db.ts";
import { buildBar, type FpBar, type FpCell, type FpStatus } from "../range/footprint.ts";
import { FP_BUCKET } from "../range/rules.ts";
import { PRIMARY_SOURCE } from "./klines.ts";

/**
 * 足迹数据（震荡智能 V4.0）：币安 USDⓈ-M 永续的 aggTrades（逐笔主动成交，同一价格同一方向的连续成交合并成一条，
 * id 在单个品种里连续），按 5 分钟一根、每档 `FP_BUCKET` USDT 汇总后存进 `footprint_rows` / `footprint_bars`，
 * 不存原始逐笔。三个来源写同一张表：WebSocket 实时（ws）、REST 补缺（rest）、公开归档复核（archive）。
 *
 * 口径：aggTrade 的 m（is_buyer_maker）为真 = 买方挂单、卖方主动 = 主动卖出；为假 = 主动买入。数量是币本位（BTC），
 * 和 K 线的 v、tbv 同单位，可以逐根对账。
 */

export const FP_SOURCE = PRIMARY_SOURCE;
const BAR = 300;
/**
 * 对账容差：足迹总量 / 主动买入量和同一根 5 分钟 K 线的相对误差。
 * 2026-11-29 由 1% 放宽到 3%（用户定）：服务器上 90 天归档有 28 根 5 分钟差 1–6%（币安 K 线的量和逐笔归档本来就有少量出入），
 * 一根就让整根 4 小时算缺、足迹模型几乎总是“缺”。
 */
export const FP_MATCH_TOL = 0.03;
/** 对账不符时写进 reason 的前缀；容差变了可以按它找回来重新对账 */
export const FP_MISMATCH = "和 K 线对账不符";

export interface AggTrade {
  id: number;
  price: number;
  qty: number;
  /** 成交时刻（毫秒） */
  ms: number;
  buyerMaker: boolean;
}

/** 一根 5 分钟足迹（内存里累加中） */
export interface Fp5 {
  t: number;
  firstId: number;
  lastId: number;
  n: number;
  buy: number;
  sell: number;
  /** id 不连续的次数（这根内部） */
  gaps: number;
  cells: Map<number, { buy: number; sell: number }>;
}

export const bucketOf = (price: number, width: number) => Math.floor(price / width + 1e-9);

/** 把一条成交加进对应的 5 分钟根；同一 id 重复到达（WS 和 REST 重叠）不重复计 */
export function addTrade(bars: Map<number, Fp5>, tr: AggTrade, width: number, seen?: { has(id: number): boolean; add(id: number): void }): boolean {
  if (seen) {
    if (seen.has(tr.id)) return false;
    seen.add(tr.id);
  }
  const t = Math.floor(tr.ms / 1000 / BAR) * BAR;
  let b = bars.get(t);
  if (!b) bars.set(t, (b = { t, firstId: tr.id, lastId: tr.id, n: 0, buy: 0, sell: 0, gaps: 0, cells: new Map() }));
  else {
    if (tr.id < b.firstId) b.firstId = tr.id;
    if (tr.id > b.lastId) b.lastId = tr.id;
  }
  b.n += 1;
  const k = bucketOf(tr.price, width);
  let c = b.cells.get(k);
  if (!c) b.cells.set(k, (c = { buy: 0, sell: 0 }));
  if (tr.buyerMaker) {
    c.sell += tr.qty;
    b.sell += tr.qty;
  } else {
    c.buy += tr.qty;
    b.buy += tr.qty;
  }
  return true;
}

/**
 * 一根是否完整：这根里的 id 正好是 [firstId, lastId] 连续的一段（条数 = lastId − firstId + 1），
 * 并且和前一根首尾相接（前一根 lastId + 1 = 这根 firstId）。前一根不知道时只看内部。
 */
export function completeness(b: Fp5, prevLastId: number | null): { status: FpStatus; reason: string | null; gaps: number } {
  const span = b.lastId - b.firstId + 1;
  const inner = span - b.n;
  const edge = prevLastId !== null ? b.firstId - prevLastId - 1 : 0;
  const gaps = Math.max(0, inner) + Math.max(0, edge);
  if (inner < 0) return { status: "partial", reason: "有重复成交", gaps };
  if (gaps > 0) return { status: "partial", reason: `缺 ${gaps} 条成交`, gaps };
  return { status: "valid", reason: null, gaps: 0 };
}

export function parseArchiveLine(line: string): AggTrade | null {
  // agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker
  const c0 = line.charCodeAt(0);
  if (!(c0 >= 48 && c0 <= 57)) return null;
  const f = line.split(",");
  if (f.length < 7) return null;
  const tr = { id: Number(f[0]), price: Number(f[1]), qty: Number(f[2]), ms: Number(f[5]), buyerMaker: f[6].trim() === "true" };
  return Number.isFinite(tr.id) && tr.price > 0 && tr.qty >= 0 && Number.isFinite(tr.ms) ? tr : null;
}

/** WebSocket / REST 的一条 aggTrade（REST 字段同 WS，没有 e / s） */
export function parseApiTrade(d: Record<string, unknown>): AggTrade | null {
  const tr = { id: Number(d.a), price: Number(d.p), qty: Number(d.q), ms: Number(d.T), buyerMaker: d.m === true };
  return Number.isFinite(tr.id) && tr.price > 0 && tr.qty >= 0 && Number.isFinite(tr.ms) ? tr : null;
}

/**
 * 流式读归档 zip 里唯一的那个 CSV：边下边解压、逐行回调，不把整份（BTC 一天约 220 MB）读进内存。
 * 返回压缩包字节数；没有这个文件（404）返回 null。
 */
export async function streamArchive(url: string, onLine: (line: string) => void, timeoutMs = 10 * 60_000): Promise<number | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status === 404) return null;
    if (!res.ok || !res.body) throw new Error(`data.binance.vision ${res.status}`);
    let bytes = 0;
    let head: Buffer | null = Buffer.alloc(0) as Buffer;
    let inflate: zlib.InflateRaw | null = null;
    let rest = "";
    let finished: Promise<void> | null = null;
    const startInflate = (method: number) => {
      if (method !== 8) throw new Error(`zip compression ${method} not supported`);
      inflate = zlib.createInflateRaw();
      inflate.setEncoding("utf8");
      inflate.on("data", (chunk: string) => {
        const text = rest + chunk;
        const lines = text.split("\n");
        rest = lines.pop() ?? "";
        for (const l of lines) onLine(l);
      });
      finished = new Promise<void>((resolve, reject) => {
        inflate!.on("end", () => resolve());
        inflate!.on("error", reject);
      });
    };
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      let chunk: Buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (head) {
        head = Buffer.concat([head, chunk]);
        if (head.length < 30) continue;
        if (head.readUInt32LE(0) !== 0x04034b50) throw new Error("not a zip file");
        const start = 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
        if (head.length < start) continue;
        startInflate(head.readUInt16LE(8));
        chunk = head.subarray(start);
        head = null;
      }
      // 解压流在 deflate 数据结束时自己停，后面的中央目录被忽略
      const inf = inflate as zlib.InflateRaw | null;
      if (inf && !inf.writableEnded && chunk.length) {
        if (!inf.write(chunk)) await new Promise((r) => inf.once("drain", r));
      }
    }
    const inf = inflate as zlib.InflateRaw | null;
    if (!inf) throw new Error("empty zip");
    if (!inf.writableEnded) inf.end();
    await finished;
    if (rest) onLine(rest);
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

export const archiveUrl = (coin: string, day: string) => `https://data.binance.vision/data/futures/um/daily/aggTrades/${coin}USDT/${coin}USDT-aggTrades-${day}.zip`;

/** 归档一整天 → 288 根 5 分钟足迹（id 连续性在整天里检查） */
export async function archiveDay(coin: string, day: string, width = FP_BUCKET[coin]): Promise<{ bars: Fp5[]; bytes: number; trades: number } | null> {
  const bars = new Map<number, Fp5>();
  let trades = 0;
  const bytes = await streamArchive(archiveUrl(coin, day), (line) => {
    const tr = parseArchiveLine(line);
    if (tr && addTrade(bars, tr, width)) trades++;
  });
  if (bytes === null) return null;
  return { bars: [...bars.values()].sort((a, b) => a.t - b.t), bytes, trades };
}

export interface StoredFpBar {
  t: number;
  firstId: number | null;
  lastId: number | null;
  n: number;
  buy: number;
  sell: number;
  gaps: number;
  status: FpStatus;
  reason: string | null;
  origin: string;
  revision: number;
}

/**
 * 写入（同一根整根替换）。已有的根数量不同就 revision + 1（之后已发出的信号不改，研究和校验按 revision 区分）。
 * `statusOf` 决定每根的状态；对账在 `reconcile` 里另做。
 */
export function storeFp(coin: string, bars: Fp5[], origin: "ws" | "rest" | "archive", statusOf: (b: Fp5, i: number) => { status: FpStatus; reason: string | null; gaps: number }, now = Date.now()) {
  const d = getDb();
  const old = d.prepare("SELECT n, buy, sell, revision FROM footprint_bars WHERE coin = ? AND source = ? AND t = ?");
  const delRows = d.prepare("DELETE FROM footprint_rows WHERE coin = ? AND source = ? AND t = ?");
  const insRow = d.prepare("INSERT INTO footprint_rows (coin, source, t, bucket, buy, sell) VALUES (?, ?, ?, ?, ?, ?)");
  const upBar = d.prepare(
    `INSERT INTO footprint_bars (coin, source, t, first_id, last_id, n, buy, sell, gaps, status, reason, origin, available_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(coin, source, t) DO UPDATE SET first_id = excluded.first_id, last_id = excluded.last_id, n = excluded.n, buy = excluded.buy,
       sell = excluded.sell, gaps = excluded.gaps, status = excluded.status, reason = excluded.reason, origin = excluded.origin,
       available_at = excluded.available_at, revision = excluded.revision`,
  );
  let revised = 0;
  d.transaction(() => {
    bars.forEach((b, i) => {
      const prev = old.get(coin, FP_SOURCE, b.t) as { n: number; buy: number; sell: number; revision: number } | undefined;
      const changed = prev && (prev.n !== b.n || Math.abs(prev.buy - b.buy) > 1e-9 || Math.abs(prev.sell - b.sell) > 1e-9);
      if (prev && !changed && origin !== "archive") return;
      const rev = prev ? prev.revision + (changed ? 1 : 0) : 0;
      if (changed) revised++;
      const st = statusOf(b, i);
      delRows.run(coin, FP_SOURCE, b.t);
      for (const [k, c] of b.cells) insRow.run(coin, FP_SOURCE, b.t, k, c.buy, c.sell);
      upBar.run(coin, FP_SOURCE, b.t, b.firstId, b.lastId, b.n, b.buy, b.sell, st.gaps, st.status, st.reason, origin, now, rev);
    });
  })();
  return { revised };
}

/** 一段时间的 5 分钟足迹汇总行（不含分档） */
export function readFpBars(coin: string, from: number, to: number): StoredFpBar[] {
  return (
    getDb()
      .prepare(
        "SELECT t, first_id AS firstId, last_id AS lastId, n, buy, sell, gaps, status, reason, origin, revision FROM footprint_bars WHERE coin = ? AND source = ? AND t >= ? AND t < ? ORDER BY t",
      )
      .all(coin, FP_SOURCE, from, to) as StoredFpBar[]
  );
}

export function lastStoredFp(coin: string): StoredFpBar | null {
  return (
    (getDb()
      .prepare("SELECT t, first_id AS firstId, last_id AS lastId, n, buy, sell, gaps, status, reason, origin, revision FROM footprint_bars WHERE coin = ? AND source = ? ORDER BY t DESC LIMIT 1")
      .get(coin, FP_SOURCE) as StoredFpBar | undefined) ?? null
  );
}

/**
 * 把 [from, to) 的 5 分钟足迹拼成周期 tf 的足迹，返回按开盘时刻查的函数（引擎的 `fpOf`）。
 * 没有任何 5 分钟足迹的根返回 null（缺数）。
 */
export function fpLookup(coin: string, tf: Timeframe, from: number, to: number): (t: number) => FpBar | null {
  const width = FP_BUCKET[coin];
  if (!width) return () => null;
  const sec = TF_SECONDS[tf];
  const parts = new Map<number, FpStatus>();
  for (const b of readFpBars(coin, from, to)) parts.set(b.t, b.status);
  if (!parts.size) return () => null;
  const byBar = new Map<number, FpCell[]>();
  const rows = getDb()
    .prepare("SELECT t, bucket, buy, sell FROM footprint_rows WHERE coin = ? AND source = ? AND t >= ? AND t < ?")
    .iterate(coin, FP_SOURCE, from, to) as Iterable<FpCell>;
  for (const r of rows) {
    const bt = Math.floor(r.t / sec) * sec;
    let arr = byBar.get(bt);
    if (!arr) byBar.set(bt, (arr = []));
    arr.push(r);
  }
  const cache = new Map<number, FpBar | null>();
  return (t: number) => {
    if (cache.has(t)) return cache.get(t)!;
    let any = false;
    for (let s = t; s < t + sec; s += BAR) if (parts.has(s)) any = true;
    const out = any ? buildBar(t, sec, width, byBar.get(t) ?? [], parts) : null;
    cache.set(t, out);
    return out;
  };
}

export interface ReconcileRow {
  t: number;
  fpTotal: number;
  barVol: number;
  volErr: number;
  fpBuy: number;
  tbv: number | null;
  buyErr: number | null;
}

/**
 * 足迹对同源 K 线（A03）：按 `bars`（5 分钟或更大的已收盘 K 线）把 5 分钟足迹合起来，比总量和主动买入量。
 * 只比两边都有、足迹内部完整的根（valid，或之前只因对账不符标的 partial）；返回逐根误差，`apply` 为真时把超出容差的
 * 5 分钟根改为 partial，之前因对账不符标 partial、现在在容差内的改回 valid。
 */
export function reconcile(coin: string, bars: Candle[], sec: number, apply = false): ReconcileRow[] {
  if (!bars.length) return [];
  const fps = readFpBars(coin, bars[0].t, bars[bars.length - 1].t + sec);
  const by = new Map<number, StoredFpBar[]>();
  for (const f of fps) {
    const bt = Math.floor(f.t / sec) * sec;
    let arr = by.get(bt);
    if (!arr) by.set(bt, (arr = []));
    arr.push(f);
  }
  const out: ReconcileRow[] = [];
  const mark = getDb().prepare("UPDATE footprint_bars SET status = 'partial', reason = ? WHERE coin = ? AND source = ? AND t = ? AND (status = 'valid' OR reason LIKE ?)");
  const unmark = getDb().prepare("UPDATE footprint_bars SET status = 'valid', reason = NULL WHERE coin = ? AND source = ? AND t = ? AND status = 'partial' AND reason LIKE ?");
  const onlyMismatch = (p: StoredFpBar) => p.status === "valid" || (p.reason ?? "").startsWith(FP_MISMATCH);
  for (const c of bars) {
    const parts = by.get(c.t);
    if (!parts || parts.length !== sec / BAR || !parts.every(onlyMismatch) || !(c.v > 0)) continue;
    const fpTotal = parts.reduce((s, p) => s + p.buy + p.sell, 0);
    const fpBuy = parts.reduce((s, p) => s + p.buy, 0);
    const volErr = Math.abs(fpTotal - c.v) / c.v;
    const buyErr = c.tbv != null && c.tbv > 0 ? Math.abs(fpBuy - c.tbv) / c.tbv : null;
    out.push({ t: c.t, fpTotal, barVol: c.v, volErr, fpBuy, tbv: c.tbv ?? null, buyErr });
    if (!apply) continue;
    if (volErr > FP_MATCH_TOL || (buyErr !== null && buyErr > FP_MATCH_TOL)) {
      const reason = `${FP_MISMATCH}：总量差 ${(volErr * 100).toFixed(2)}%${buyErr !== null ? `，主动买入差 ${(buyErr * 100).toFixed(2)}%` : ""}`;
      for (const p of parts) mark.run(reason, coin, FP_SOURCE, p.t, `${FP_MISMATCH}%`);
    } else for (const p of parts) if (p.status !== "valid") unmark.run(coin, FP_SOURCE, p.t, `${FP_MISMATCH}%`);
  }
  return out;
}

/** 删掉 `keepDays` 之前的 5 分钟足迹（每日清理调用） */
export function pruneFootprint(keepDays: number, nowSec = Date.now() / 1000): number {
  const cut = Math.floor(nowSec - keepDays * 86400);
  const d = getDb();
  const a = d.prepare("DELETE FROM footprint_rows WHERE t < ?").run(cut).changes;
  d.prepare("DELETE FROM footprint_bars WHERE t < ?").run(cut);
  return a;
}

/** 足迹覆盖：最早、最新、各状态根数 */
export function footprintCoverage(coin: string) {
  const d = getDb();
  const r = d
    .prepare(
      "SELECT MIN(t) AS first, MAX(t) AS last, COUNT(*) AS n, SUM(status = 'valid') AS valid, SUM(status = 'partial') AS partial, SUM(revision > 0) AS revised FROM footprint_bars WHERE coin = ? AND source = ?",
    )
    .get(coin, FP_SOURCE) as { first: number | null; last: number | null; n: number; valid: number | null; partial: number | null; revised: number | null };
  const rows = (d.prepare("SELECT COUNT(*) AS n FROM footprint_rows WHERE coin = ? AND source = ?").get(coin, FP_SOURCE) as { n: number }).n;
  return { ...r, valid: r.valid ?? 0, partial: r.partial ?? 0, revised: r.revised ?? 0, rows };
}
