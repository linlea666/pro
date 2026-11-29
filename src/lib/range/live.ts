import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { getDb } from "../server/db.ts";
import { getState } from "../server/settings.ts";
import { logger } from "../server/log.ts";
import { closedThrough, getKlines, PRIMARY_SOURCE, type KlineResult } from "../data/klines.ts";
import { fpLookup, lastStoredFp } from "../data/footprint.ts";
import { initState, replay, step, type RangeEvent, type RangeSnap, type RangeState } from "./engine.ts";
import { ALGO_VERSION, configHash, FP_BUCKET, RANGE_RULES } from "./rules.ts";

/**
 * 服务器上的震荡智能（研究和页面共用 engine.ts）：每个 币 × 周期 × 参数 hash × 数据口径 一条“血统”（lineage），
 * 状态存 `range_state`（checkpoint），事件追加进 `range_events`（只插不改），箱体进 `range_boxes`，
 * 有事件的根和最近 300 根的快照进 `range_snapshots`。页面关掉也照算：由 server/rangejob.ts 在每根收盘后推进。
 */

export const RANGE_COINS = ["BTC", "ETH"];
export const RANGE_TFS: Timeframe[] = ["1h", "4h", "1d"];
/** 1 小时从一年前开始算（服务器 1 小时只存 2 年，起点不能被每日清理删掉） */
const ANCHOR_DAYS: Partial<Record<Timeframe, number>> = { "1h": 365 };
/** 收盘后最多等这么久让足迹落库；过了就按缺数算这一根（事件发出后不再改） */
export const FP_WAIT_SEC = 180;
/** 存储里结束超过一天的 K 线视为定稿（历史补齐写的）；更近的只用这次刚取到、确实已收盘的 */
const SETTLED_SEC = 86400;
const KEEP_SNAPS = 300;
const CHECKPOINT_EVERY = 7 * 86400;
const CHECKPOINT_KEEP = 8;

/**
 * 有足迹的币带上足迹纪元 `range.fpEpoch`（归档回补第一次补齐时设）：开关刚打开时历史足迹还没补，
 * 那时算的根足迹全缺、事件又只追加不改，所以补齐后换一条新血统用完整足迹从头算，旧的留着不动。
 */
export const fpEpoch = (coin: string) => (FP_BUCKET[coin] ? `|e${getState("range.fpEpoch") ?? "0"}` : "");
export const dataVersionOf = (coin: string, anchorT: number) => `fp${FP_BUCKET[coin] ?? 0}|a${anchorT}${fpEpoch(coin)}`;

export interface Lineage {
  lineage: string;
  coin: string;
  tf: Timeframe;
  config: string;
  dataVersion: string;
  anchorT: number;
  lastT: number;
  updatedAt: number;
}

interface StateRow {
  lineage: string;
  coin: string;
  tf: Timeframe;
  config: string;
  data_version: string;
  anchor_t: number;
  last_t: number;
  state: string;
  updated_at: number;
}

const toLineage = (r: StateRow): Lineage => ({ lineage: r.lineage, coin: r.coin, tf: r.tf, config: r.config, dataVersion: r.data_version, anchorT: r.anchor_t, lastT: r.last_t, updatedAt: r.updated_at });

/** 当前参数下这个币和周期的血统（还没开始算时为 null） */
export function currentLineage(coin: string, tf: Timeframe): Lineage | null {
  const r = getDb()
    .prepare("SELECT * FROM range_state WHERE coin = ? AND tf = ? AND config = ? AND data_version LIKE ? ORDER BY updated_at DESC LIMIT 1")
    .get(coin, tf, configHash(), `fp${FP_BUCKET[coin] ?? 0}|a%${fpEpoch(coin)}`) as StateRow | undefined;
  return r ? toLineage(r) : null;
}

const candleRows = (coin: string, tf: Timeframe, afterT: number): Candle[] =>
  (getDb().prepare("SELECT t, o, h, l, c, v, tbv FROM candles WHERE coin = ? AND tf = ? AND source = ? AND t > ? ORDER BY t").all(coin, tf, PRIMARY_SOURCE, afterT) as (Candle & { tbv: number | null })[]).map(
    (r) => (r.tbv == null ? { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v } : r),
  );

/**
 * t 之后可以喂给引擎的已收盘 K 线（连续一段）：结束超过一天的用存储里的；更近的必须来自刚取到的主数据源
 * （`fresh`），并且在那次取数之前已经收盘。取数失败或落到备用来源时就停在定稿的那段。
 */
export function closedAfter(coin: string, tf: Timeframe, afterT: number, nowSec: number, fresh: KlineResult | null): Candle[] {
  const sec = TF_SECONDS[tf];
  const freshOk = fresh && fresh.source === PRIMARY_SOURCE;
  const closedTo = freshOk ? closedThrough(fresh!) : 0;
  const freshBy = new Map<number, Candle>();
  if (freshOk) for (const c of fresh!.candles) freshBy.set(c.t, c);
  const out: Candle[] = [];
  for (const c of candleRows(coin, tf, afterT)) {
    const end = c.t + sec;
    if (end <= nowSec - SETTLED_SEC) out.push(c);
    else {
      const f = freshBy.get(c.t);
      if (f && end <= closedTo) out.push(f);
      else break;
    }
  }
  return out;
}

/** 足迹够不够：没有逐笔的币永远够；有逐笔的币，最新落库的 5 分钟根要盖过这一根，或者已经等过 FP_WAIT_SEC */
function fpReady(coin: string, c: Candle, sec: number, nowSec: number): boolean {
  if (!FP_BUCKET[coin]) return true;
  const last = lastStoredFp(coin);
  if (last && last.t + 300 >= c.t + sec) return true;
  return nowSec >= c.t + sec + FP_WAIT_SEC;
}

function saveEvents(lineage: string, events: RangeEvent[], now: number) {
  const ins = getDb().prepare("INSERT OR IGNORE INTO range_events (lineage, box_id, seq, t, type, model, dir, price, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let added = 0;
  for (const e of events) added += ins.run(lineage, e.boxId, e.seq, e.t, e.type, e.model ?? null, e.dir ?? null, e.price, JSON.stringify(e.data), now).changes;
  return added;
}

const boxSummary = (s: RangeSnap) =>
  JSON.stringify({ age: s.age, poc: s.poc, vaLow: s.vaLow, vaHigh: s.vaHigh, bins: s.bins, binDeltas: s.binDeltas, coverage: s.coverage, flow: s.flow, tbFlow: s.tbFlow, insideFlow: s.insideFlow, clvScore: s.clvScore, j0: s.j0.frozen, j0t: s.j0t.frozen });

export interface AdvanceResult {
  coin: string;
  tf: Timeframe;
  lineage: string;
  bars: number;
  events: RangeEvent[];
  created: boolean;
  lastT: number | null;
  ms: number;
}

/**
 * 推进一条血统到最新的已收盘 K 线。第一次运行从起点整段重放（4 小时 5 年约 0.2 秒）；之后从 checkpoint 接着算。
 * `fresh` 为 null 时自己取一次主数据源；测试和命令行可以传入。
 */
export async function advanceRange(coin: string, tf: Timeframe, opts: { nowMs?: number; fresh?: KlineResult | null; skipFetch?: boolean } = {}): Promise<AdvanceResult> {
  const t0 = Date.now();
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sec = TF_SECONDS[tf];
  const d = getDb();
  let fresh = opts.fresh ?? null;
  if (fresh === null && !opts.skipFetch) fresh = await getKlines(coin, tf, 300).catch(() => null);

  let lin = currentLineage(coin, tf);
  let state: RangeState;
  let created = false;
  if (!lin) {
    const first = d.prepare("SELECT MIN(t) AS t FROM candles WHERE coin = ? AND tf = ? AND source = ?").get(coin, tf, PRIMARY_SOURCE) as { t: number | null };
    if (first.t == null) return { coin, tf, lineage: "", bars: 0, events: [], created: false, lastT: null, ms: Date.now() - t0 };
    const keep = ANCHOR_DAYS[tf];
    const anchorT = keep ? Math.max(first.t, Math.floor((nowSec - keep * 86400) / sec) * sec) : first.t;
    const dv = dataVersionOf(coin, anchorT);
    const config = configHash();
    lin = { lineage: `${coin}|${tf}|${PRIMARY_SOURCE}|${config}|${dv}`, coin, tf, config, dataVersion: dv, anchorT, lastT: anchorT - sec, updatedAt: nowMs };
    state = initState(RANGE_RULES);
    created = true;
  } else {
    const row = d.prepare("SELECT state FROM range_state WHERE lineage = ?").get(lin.lineage) as { state: string };
    state = JSON.parse(row.state) as RangeState;
  }

  const bars = closedAfter(coin, tf, lin.lastT, nowSec, fresh);
  const take: Candle[] = [];
  for (const c of bars) {
    if (!fpReady(coin, c, sec, nowSec)) break;
    take.push(c);
  }
  if (!take.length && !created) return { coin, tf, lineage: lin.lineage, bars: 0, events: [], created, lastT: lin.lastT, ms: Date.now() - t0 };

  const fpFrom = (take[0]?.t ?? lin.lastT) - RANGE_RULES.n * sec;
  const fpOf = take.length ? fpLookup(coin, tf, fpFrom, take[take.length - 1].t + sec) : () => null;
  const events: RangeEvent[] = [];
  const snaps: RangeSnap[] = [];
  const keepFrom = take.length - KEEP_SNAPS;
  for (let k = 0; k < take.length; k++) {
    const r = step(state, take[k], fpOf, RANGE_RULES);
    events.push(...r.events);
    if (k >= keepFrom || r.events.length || r.snap.ev !== 0) snaps.push(r.snap);
  }
  const lastT = take.length ? take[take.length - 1].t : lin.lastT;

  const insSnap = d.prepare("INSERT OR REPLACE INTO range_snapshots (lineage, t, data) VALUES (?, ?, ?)");
  const insBox = d.prepare("INSERT OR IGNORE INTO range_boxes (lineage, box_id, start_t, hi, lo, data) VALUES (?, ?, ?, ?, ?, ?)");
  const upBox = d.prepare("UPDATE range_boxes SET data = ? WHERE lineage = ? AND box_id = ?");
  const endBox = d.prepare("UPDATE range_boxes SET end_t = ?, end_dir = ? WHERE lineage = ? AND box_id = ? AND end_t IS NULL");
  d.transaction(() => {
    saveEvents(lin!.lineage, events, nowMs);
    for (const e of events) {
      if (e.type === "box_formed") insBox.run(lin!.lineage, e.boxId, Number(e.data.start ?? e.boxId), Number(e.data.hi), Number(e.data.lo), "{}");
      if (e.type === "break_up" || e.type === "break_down") endBox.run(e.t, e.type === "break_up" ? 1 : -1, lin!.lineage, e.boxId);
    }
    for (const s of snaps) {
      insSnap.run(lin!.lineage, s.t, JSON.stringify(s));
      if (s.active && s.boxId !== null) upBox.run(boxSummary(s), lin!.lineage, s.boxId);
    }
    d.prepare(
      `INSERT INTO range_state (lineage, coin, tf, config, data_version, anchor_t, last_t, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(lineage) DO UPDATE SET last_t = excluded.last_t, state = excluded.state, updated_at = excluded.updated_at`,
    ).run(lin!.lineage, coin, tf, lin!.config, lin!.dataVersion, lin!.anchorT, lastT, JSON.stringify(state), nowMs);
    // 快照：有事件的根永久保留，其余只留最近 KEEP_SNAPS 根
    d.prepare(
      `DELETE FROM range_snapshots WHERE lineage = ? AND t < (SELECT MIN(t) FROM (SELECT t FROM range_snapshots WHERE lineage = ? ORDER BY t DESC LIMIT ?))
       AND t NOT IN (SELECT t FROM range_events WHERE lineage = ?)`,
    ).run(lin!.lineage, lin!.lineage, KEEP_SNAPS, lin!.lineage);
    // checkpoint：每周一份，留最近 8 份（每日校验从最早一份重放）
    const lastCp = d.prepare("SELECT MAX(t) AS t FROM range_checkpoints WHERE lineage = ?").get(lin!.lineage) as { t: number | null };
    if (take.length && (lastCp.t == null || lastT - lastCp.t >= CHECKPOINT_EVERY)) {
      d.prepare("INSERT OR REPLACE INTO range_checkpoints (lineage, t, state) VALUES (?, ?, ?)").run(lin!.lineage, lastT, JSON.stringify(state));
      d.prepare("DELETE FROM range_checkpoints WHERE lineage = ? AND t NOT IN (SELECT t FROM range_checkpoints WHERE lineage = ? ORDER BY t DESC LIMIT ?)").run(lin!.lineage, lin!.lineage, CHECKPOINT_KEEP);
    }
  })();
  return { coin, tf, lineage: lin.lineage, bars: take.length, events, created, lastT, ms: Date.now() - t0 };
}

export interface VerifyResult {
  lineage: string;
  from: number | null;
  bars: number;
  stored: number;
  replayed: number;
  mismatches: { boxId: number; seq: number; stored: string | null; replayed: string | null }[];
}

/**
 * 校验（生产上的“前缀不变”）：从最早的 checkpoint 重放到最新，逐条比较重放出的事件和库里已发出的事件。
 * 足迹被归档修订过的根可能导致差异，差异逐条列出，不改已发出的事件。
 */
export function verifyRange(coin: string, tf: Timeframe): VerifyResult | null {
  const lin = currentLineage(coin, tf);
  if (!lin) return null;
  const d = getDb();
  const cp = d.prepare("SELECT t, state FROM range_checkpoints WHERE lineage = ? ORDER BY t LIMIT 1").get(lin.lineage) as { t: number; state: string } | undefined;
  if (!cp || cp.t >= lin.lastT) return { lineage: lin.lineage, from: cp?.t ?? null, bars: 0, stored: 0, replayed: 0, mismatches: [] };
  const sec = TF_SECONDS[tf];
  const candles = candleRows(coin, tf, cp.t).filter((c) => c.t <= lin.lastT);
  const fpOf = candles.length ? fpLookup(coin, tf, cp.t - RANGE_RULES.n * sec, lin.lastT + sec) : () => null;
  const r = replay(candles, fpOf, RANGE_RULES, 0, JSON.parse(cp.state) as RangeState);
  const stored = d.prepare("SELECT box_id AS boxId, seq, t, type, model, dir, price, data FROM range_events WHERE lineage = ? AND t > ? AND t <= ? ORDER BY t, box_id, seq").all(lin.lineage, cp.t, lin.lastT) as {
    boxId: number;
    seq: number;
    t: number;
    type: string;
    model: string | null;
    dir: number | null;
    price: number;
    data: string;
  }[];
  const key = (e: { boxId: number; seq: number }) => `${e.boxId}:${e.seq}`;
  const sig = (e: { t: number; type: string; model?: string | null; dir?: number | null; price: number }) => `${e.t}|${e.type}|${e.model ?? ""}|${e.dir ?? ""}|${e.price}`;
  const a = new Map(stored.map((e) => [key(e), sig(e)]));
  const b = new Map(r.events.map((e) => [key(e), sig(e)]));
  const mismatches: VerifyResult["mismatches"] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(k) !== b.get(k)) {
      const [boxId, seq] = k.split(":").map(Number);
      mismatches.push({ boxId, seq, stored: a.get(k) ?? null, replayed: b.get(k) ?? null });
    }
  }
  if (mismatches.length) logger.warn("engine", "震荡智能重放校验有差异", { lineage: lin.lineage, n: mismatches.length, first: mismatches[0] });
  return { lineage: lin.lineage, from: cp.t, bars: candles.length, stored: stored.length, replayed: r.events.length, mismatches };
}

// ---------------------------------------------------------------- reads for the API and CLI

export interface StoredEvent extends RangeEvent {
  createdAt: number;
}

export function readEvents(lineage: string, opts: { limit?: number; beforeT?: number; types?: string[]; from?: number } = {}): StoredEvent[] {
  const where = ["lineage = ?"];
  const args: (string | number)[] = [lineage];
  if (opts.beforeT != null) (where.push("t < ?"), args.push(opts.beforeT));
  if (opts.from != null) (where.push("t >= ?"), args.push(opts.from));
  if (opts.types?.length) (where.push(`type IN (${opts.types.map(() => "?").join(",")})`), args.push(...opts.types));
  const rows = getDb()
    .prepare(`SELECT box_id AS boxId, seq, t, type, model, dir, price, data, created_at AS createdAt FROM range_events WHERE ${where.join(" AND ")} ORDER BY t DESC, box_id DESC, seq DESC LIMIT ?`)
    .all(...args, Math.min(opts.limit ?? 50, 5000)) as (Omit<StoredEvent, "data"> & { data: string; model: string | null; dir: number | null })[];
  return rows.map((r) => ({ ...r, model: (r.model ?? undefined) as StoredEvent["model"], dir: (r.dir ?? undefined) as StoredEvent["dir"], data: JSON.parse(r.data) }));
}

export function readSnapshot(lineage: string, t?: number): RangeSnap | null {
  const row = (
    t == null
      ? getDb().prepare("SELECT data FROM range_snapshots WHERE lineage = ? ORDER BY t DESC LIMIT 1").get(lineage)
      : getDb().prepare("SELECT data FROM range_snapshots WHERE lineage = ? AND t <= ? ORDER BY t DESC LIMIT 1").get(lineage, t)
  ) as { data: string } | undefined;
  return row ? (JSON.parse(row.data) as RangeSnap) : null;
}

export interface StoredBox {
  boxId: number;
  startT: number;
  hi: number;
  lo: number;
  endT: number | null;
  endDir: 1 | -1 | null;
  poc: number | null;
  vaLow: number | null;
  vaHigh: number | null;
  bins: number[] | null;
  binDeltas: number[] | null;
  coverage: number | null;
}

export function readBoxes(lineage: string, fromT: number): StoredBox[] {
  const rows = getDb()
    .prepare("SELECT box_id AS boxId, start_t AS startT, hi, lo, end_t AS endT, end_dir AS endDir, data FROM range_boxes WHERE lineage = ? AND (end_t IS NULL OR end_t >= ?) ORDER BY box_id")
    .all(lineage, fromT) as (Omit<StoredBox, "poc" | "vaLow" | "vaHigh" | "bins" | "binDeltas" | "coverage"> & { data: string })[];
  return rows.map(({ data, ...r }) => {
    const x = JSON.parse(data) as Partial<StoredBox>;
    return { ...r, poc: x.poc ?? null, vaLow: x.vaLow ?? null, vaHigh: x.vaHigh ?? null, bins: x.bins ?? null, binDeltas: x.binDeltas ?? null, coverage: x.coverage ?? null };
  });
}

export const rangeMeta = () => ({ algorithmVersion: ALGO_VERSION, configHash: configHash(), source: PRIMARY_SOURCE });
