import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { getKlines, PRIMARY_SOURCE, readStored } from "../data/klines.ts";
import { analyze } from "../analysis.ts";
import { getWatch } from "../watch.ts";
import { getTrendPlan } from "../trendplan.ts";
import { getPa } from "../pa.ts";
import { getChanSim, isChanSimCoin } from "../chansim.ts";
import { computeIndicators } from "../ta/indicators.ts";
import { computeTd } from "../ta/td.ts";
import { indicatorFlips, signalEvents } from "../ta/signals.ts";
import * as ta from "../ta/core.ts";
import { FOCUS_RULES, fromAnchor, fromChan, fromLight, fromPa, fromPlan, fromSignals, fromWatch, groupOf, type FwdRecord, type RuleGroup } from "../forward/collect.ts";
import { ruleName } from "../forward/names.ts";
import { buildSeries, CTL_DAYS, fwdVerdict, HOLD, isLive, MIN_N, ruleStats, settle, type FwdVerdict, type RuleStats, type Series, type Settled } from "../forward/settle.ts";
import { getDb } from "./db.ts";
import { coinIds } from "./coins.ts";
import { env } from "./env.ts";
import { logger } from "./log.ts";
import { currentParams } from "./params-store.ts";
import { getState, setState } from "./settings.ts";

/**
 * 前瞻记录的后台任务和报告。每根 15 分钟收盘后约 75 秒（盯盘提醒之后），按收盘的周期取页面同一份结果
 * （getWatch / getTrendPlan / getPa / getChanSim 都有缓存，页面在用的就是这些），把新出现的交易信号写进 `fwd_signals`
 * （只追加；同一规则、币、方向、时刻只记一次）。每轮往回看两根，错过的会补上，但补上的离收盘超过 30 分钟，报告里算“补记”、不进统计。
 * 信号注册表、指标翻转、价格锚定用本地已收盘 K 线直接算（同研究）；红绿灯读缓存的分析，只在变色时记。
 */

const BAR = 900;
const DELAY_MS = 75_000;
/** 信号、指标翻转用最近这么多根（长周期指标要预热） */
const SIGNAL_BARS = 1000;
/** 价格锚定的冷却：同方向这么多根内只记一次（同研究的持有期） */
const ANCHOR_COOL: Record<string, number> = { "4h": 18, "1d": 10 };

export interface ForwardRunStats {
  closeSec: number;
  at: number;
  ms: number;
  inserted: number;
  seen: number;
  errors: string[];
  /** 各模块合计用时（毫秒），看后台负担 */
  timing: Record<string, number>;
}

export function closedTfs(closeSec: number): Timeframe[] {
  const out: Timeframe[] = ["15m"];
  if (closeSec % 3600 === 0) out.push("1h");
  if (closeSec % 14400 === 0) out.push("4h");
  if (closeSec % 86400 === 0) out.push("1d");
  return out;
}

/** 写入（重复的忽略），返回新写入几条。 */
export function insertRecords(recs: FwdRecord[], version: string, nowMs = Date.now()): number {
  if (!recs.length) return 0;
  const st = getDb().prepare(
    "INSERT OR IGNORE INTO fwd_signals (rule, coin, tf, dir, t, entry, stop, atr, size, recorded_at, version, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let n = 0;
  getDb().transaction(() => {
    for (const r of recs) {
      if (!Number.isFinite(r.entry) || !(r.atr > 0)) continue;
      n += st.run(r.rule, r.coin, r.tf, r.dir, r.t, r.entry, r.stop, r.atr, r.size, nowMs, version, r.detail ? JSON.stringify(r.detail) : null).changes;
    }
  })();
  return n;
}

/** 本地已收盘的 K 线（先让交易所数据跟上）；最后一根收盘不到 `closeSec` 时为 null。 */
async function closedBars(coin: string, tf: Timeframe, closeSec: number, limit: number): Promise<Candle[] | null> {
  const sec = TF_SECONDS[tf];
  for (let k = 0; ; k++) {
    await getKlines(coin, tf).catch(() => undefined);
    const c = readStored(coin, tf, PRIMARY_SOURCE, limit + 2).filter((x) => x.t + sec <= closeSec);
    if (c.length && c[c.length - 1].t + sec === closeSec) return c.slice(-limit);
    if (k === 1) return null;
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

/** 一轮：`closeSec` 那根 15 分钟收盘后，按这次收盘的周期收集。`tfs` 默认按收盘时刻算（启动时传全部）。 */
export async function runForward(closeSec: number, tfs: Timeframe[] = closedTfs(closeSec)): Promise<ForwardRunStats> {
  const t0 = Date.now();
  const params = currentParams();
  const ep = params.engine;
  const version = `${env.version}|p${params.version}`;
  const errors: string[] = [];
  const recs: FwdRecord[] = [];
  // 每个周期按它自己最近一次收盘对齐（启动和手动收集时传进来的周期不一定在这根 15 分钟收盘）
  const closeOf = (tf: Timeframe) => Math.floor(closeSec / TF_SECONDS[tf]) * TF_SECONDS[tf];
  const since = (tf: Timeframe) => closeOf(tf) - 2 * TF_SECONDS[tf];
  const lightPrev = JSON.parse(getState("forward.light") ?? "{}") as Record<string, string>;
  const timing: Record<string, number> = {};
  const tryDo = async (what: string, f: () => Promise<FwdRecord[]> | FwdRecord[]) => {
    const t1 = Date.now();
    const mod = what.split(" ").slice(1).join(" ");
    try {
      recs.push(...(await f()));
    } catch (e) {
      errors.push(`${what}: ${(e as Error).message}`.slice(0, 200));
    }
    timing[mod] = (timing[mod] ?? 0) + Date.now() - t1;
    await new Promise((r) => setImmediate(r));
  };

  for (const coin of coinIds()) {
    await tryDo(`${coin} 盯盘`, async () => {
      const v = await getWatch(coin);
      return v.end >= closeSec ? fromWatch(v, Math.min(since("15m"), closeSec - 2 * 3600)) : [];
    });
    for (const tf of tfs) {
      await tryDo(`${coin} 裸K ${tf}`, async () => {
        const v = await getPa(coin, tf as "15m" | "1h" | "4h" | "1d");
        return v.end >= closeOf(tf) ? fromPa(v, since(tf)) : [];
      });
      if (tf === "4h" || tf === "1d") {
        await tryDo(`${coin} 计划 ${tf}`, async () => {
          const p = await getTrendPlan(coin, tf);
          return p.lastClosedT + TF_SECONDS[tf] >= closeOf(tf) ? fromPlan(p, since(tf)) : [];
        });
      }
      if (tf === "15m") continue;
      await tryDo(`${coin} 信号 ${tf}`, async () => {
        const c = await closedBars(coin, tf, closeOf(tf), SIGNAL_BARS);
        if (!c) return [];
        const atr = ta.atr(c, 14);
        const panel = computeIndicators(c, undefined, ep.indicators);
        const td = computeTd(c, ep.td);
        const out = fromSignals(coin, tf, c, atr, signalEvents(c, panel, td, ep), indicatorFlips(panel), since(tf));
        if (ANCHOR_COOL[tf]) {
          // 价格锚定要本币更长的历史（只用当时之前的）
          const long = readStored(coin, tf, PRIMARY_SOURCE, 5000).filter((x) => x.t + TF_SECONDS[tf] <= closeOf(tf));
          out.push(...fromAnchor(coin, tf, long, ta.atr(long, 14), ANCHOR_COOL[tf], since(tf)));
        }
        const a = await analyze(coin, tf);
        if (a.lastClosedT + TF_SECONDS[tf] === closeOf(tf)) {
          const key = `${coin}:${tf}`;
          out.push(...fromLight(coin, tf, a.verdict.light, lightPrev[key], closeOf(tf), a.closedPrice, atr[atr.length - 1]));
          lightPrev[key] = a.verdict.light;
        }
        return out;
      });
    }
    if (isChanSimCoin(coin)) await tryDo(`${coin} 缠论模拟`, async () => fromChan(await getChanSim(coin), closeSec - 2 * 14400));
  }
  setState("forward.light", JSON.stringify(lightPrev));
  const inserted = insertRecords(recs, version);
  const stats: ForwardRunStats = { closeSec, at: Date.now(), ms: Date.now() - t0, inserted, seen: recs.length, errors: errors.slice(0, 10), timing };
  setState("forward.last", JSON.stringify(stats));
  if (errors.length) logger.warn("engine", "前瞻记录：部分模块失败", { errors: errors.slice(0, 5), count: errors.length });
  if (inserted) logger.info("engine", `前瞻记录：新记 ${inserted} 条`, { closeSec, ms: stats.ms });
  return stats;
}

const g = globalThis as unknown as { __slForward?: NodeJS.Timeout };

/** 每根 15 分钟收盘后约 75 秒跑一轮；启动时先按上一根收盘把各周期都收一次（往回两根，多半是补记）。 */
export function startForward() {
  if (g.__slForward) return;
  const schedule = (first: boolean) => {
    const now = Date.now();
    const close = first ? Math.floor(now / 1000 / BAR) * BAR : (Math.floor(now / 1000 / BAR) + 1) * BAR;
    const wait = first ? 60_000 : close * 1000 + DELAY_MS - now;
    g.__slForward = setTimeout(async () => {
      try {
        await runForward(close, first ? ["15m", "1h", "4h", "1d"] : undefined);
      } catch (e) {
        logger.error("engine", "前瞻记录失败", { error: e });
      }
      schedule(false);
    }, wait);
    g.__slForward.unref?.();
  };
  schedule(true);
}

// ---------------------------------------------------------------- 报告

export interface FwdRow extends FwdRecord {
  id: number;
  recordedAt: number;
  version: string;
}

export function readRecords(opts: { since?: number; prefix?: string } = {}): FwdRow[] {
  const rows = getDb()
    .prepare("SELECT id, rule, coin, tf, dir, t, entry, stop, atr, size, recorded_at, version, detail FROM fwd_signals WHERE t >= ? AND rule LIKE ? ORDER BY t")
    .all(opts.since ?? 0, `${opts.prefix ?? ""}%`) as (Omit<FwdRow, "recordedAt" | "detail"> & { recorded_at: number; detail: string | null })[];
  return rows.map((r) => ({ ...r, dir: r.dir as 1 | -1, recordedAt: r.recorded_at, detail: r.detail ? JSON.parse(r.detail) : undefined }));
}

function barsFrom(coin: string, tf: Timeframe, from: number): Candle[] {
  const now = Date.now() / 1000;
  return (
    getDb().prepare("SELECT t, o, h, l, c, v FROM candles WHERE coin = ? AND tf = ? AND source = ? AND t >= ? ORDER BY t").all(coin, tf, PRIMARY_SOURCE, from) as Candle[]
  ).filter((x) => x.t + TF_SECONDS[tf] <= now);
}

export interface ForwardReport {
  rows: RuleStats[];
  settled: { rec: FwdRow; s: Settled }[];
  since: number;
}

/** 按规则汇总；每个币 × 周期读一次 K 线（从最早一条记录往前 35 天起，给 ATR 预热和随机对照）。 */
export function forwardReport(opts: { since?: number; prefix?: string } = {}): ForwardReport {
  const recs = readRecords(opts);
  const groups = new Map<string, FwdRow[]>();
  for (const r of recs) {
    const k = `${r.coin}|${r.tf}|${r.rule.startsWith("watch.") ? "w" : ""}`;
    const list = groups.get(k);
    if (list) list.push(r);
    else groups.set(k, [r]);
  }
  const settled: ForwardReport["settled"] = [];
  for (const [k, list] of groups) {
    const [coin, tf, w] = k.split("|") as [string, Timeframe, string];
    const from = Math.min(...list.map((x) => x.t)) - (CTL_DAYS + 5) * 86400;
    const c = barsFrom(coin, tf, from);
    const s: Series = buildSeries(c, tf, w ? barsFrom(coin, "1h", from - 10 * 86400) : undefined);
    for (const rec of list) settled.push({ rec, s: settle(rec, s) });
  }
  const byRule = new Map<string, typeof settled>();
  for (const x of settled) {
    const list = byRule.get(x.rec.rule);
    if (list) list.push(x);
    else byRule.set(x.rec.rule, [x]);
  }
  const rows = [...byRule].map(([rule, list]) => ruleStats(rule, list)).sort((a, b) => a.rule.localeCompare(b.rule));
  return { rows, settled, since: opts.since ?? 0 };
}

export function lastForwardRun(): ForwardRunStats | null {
  const s = getState("forward.last");
  return s ? (JSON.parse(s) as ForwardRunStats) : null;
}

// ---------------------------------------------------------------- 页面（/forward）

export interface ForwardRuleView extends RuleStats {
  name: string;
  group: RuleGroup;
  verdict: FwdVerdict;
}

export interface ForwardRecent {
  t: number;
  coin: string;
  rule: string;
  name: string;
  dir: 1 | -1;
  entry: number;
  stop: number | null;
  size: number;
  late: boolean;
  follow: number | null;
  exitT: number | null;
}

export interface ForwardPage {
  computedAt: number;
  /** 统计从哪天起（秒，0 = 全部） */
  since: number;
  /** 最早一条记录（秒），还没有为 null */
  firstT: number | null;
  last: ForwardRunStats | null;
  totals: { n: number; live: number; done: number; rules: number };
  rows: ForwardRuleView[];
  focus: { rule: string; why: string; row: ForwardRuleView | null }[];
  recent: ForwardRecent[];
  minN: number;
  hold: Record<string, number>;
}

const RECENT = 40;
const PAGE_TTL_MS = 5 * 60_000;
const pg = globalThis as unknown as { __slFwdPage?: Map<number, { at: number; value: ForwardPage }>; __slFwdPending?: Map<number, Promise<ForwardPage>> };
const pageCache = (pg.__slFwdPage ??= new Map());
const pagePending = (pg.__slFwdPending ??= new Map());

export function computeForwardPage(days: number, nowMs = Date.now()): ForwardPage {
  const since = days > 0 ? Math.floor(nowMs / 1000) - days * 86400 : 0;
  const rep = forwardReport({ since });
  const rows: ForwardRuleView[] = rep.rows.map((r) => ({ ...r, name: ruleName(r.rule), group: groupOf(r.rule), verdict: fwdVerdict(r) }));
  const byRule = new Map(rows.map((r) => [r.rule, r]));
  const recent = [...rep.settled]
    .sort((a, b) => b.rec.t - a.rec.t || a.rec.rule.localeCompare(b.rec.rule))
    .slice(0, RECENT)
    .map(({ rec, s }) => ({
      t: rec.t, coin: rec.coin, rule: rec.rule, name: ruleName(rec.rule), dir: rec.dir, entry: rec.entry, stop: rec.stop, size: rec.size,
      late: !isLive(rec), follow: s.follow, exitT: s.exitT,
    }));
  const first = getDb().prepare("SELECT MIN(t) AS t FROM fwd_signals").get() as { t: number | null };
  return {
    computedAt: nowMs, since, firstT: first.t, last: lastForwardRun(),
    totals: { n: rows.reduce((a, r) => a + r.n, 0), live: rows.reduce((a, r) => a + r.live, 0), done: rows.reduce((a, r) => a + r.done, 0), rules: rows.length },
    rows, focus: FOCUS_RULES.map((f) => ({ ...f, row: byRule.get(f.rule) ?? null })), recent, minN: MIN_N, hold: HOLD,
  };
}

/** 页面接口：每个时间范围缓存 5 分钟，同时只算一次。 */
export async function getForwardPage(days: number): Promise<ForwardPage> {
  const hit = pageCache.get(days);
  if (hit && Date.now() - hit.at < PAGE_TTL_MS) return hit.value;
  const running = pagePending.get(days);
  if (running) return running;
  const p = (async () => {
    await new Promise((r) => setImmediate(r));
    const value = computeForwardPage(days);
    pageCache.set(days, { at: Date.now(), value });
    return value;
  })();
  pagePending.set(days, p);
  try {
    return await p;
  } finally {
    pagePending.delete(days);
  }
}
