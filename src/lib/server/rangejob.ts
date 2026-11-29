import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { logger } from "./log.ts";
import { raiseAlert } from "./alert.ts";
import { getSetting, getState, setState } from "./settings.ts";
import { getDb } from "./db.ts";
import { advanceRange, currentLineage, RANGE_COINS, RANGE_TFS, verifyRange } from "../range/live.ts";
import { FP_COINS } from "../range/rules.ts";
import { archiveDay, completeness, FP_MATCH_TOL, FP_MISMATCH, FP_SOURCE, pruneFootprint, readFpBars, reconcile, storeFp } from "../data/footprint.ts";
import { PRIMARY_SOURCE } from "../data/klines.ts";
import type { Candle } from "../types.ts";
import type { RoundEvents } from "./rangealert.ts";

/**
 * 震荡智能的后台（开关 `range.enabled`）：
 * - 每 30 秒一轮：有新收盘的 币 × 周期 就从 checkpoint 往前推进（只算新根，毫秒级），然后跑邮件提醒；
 * - 逐笔采集（BTC）常驻网站进程，只累加 5 分钟分档；
 * - 归档回补 / 复核、对账、清理放子进程（`cli.ts range-job`，nice 10、heap 384 MB、30 分钟超时），
 *   不和每周研究同时跑；每天一次从最早的 checkpoint 重放校验（在网站进程里，几千根，几十毫秒）。
 * 优先级：页面请求 > 采集 > 收盘推进 > 回补 / 校验。
 */

const ROUND_MS = 30_000;
const DAY = 86400;
const CHILD_HEAP_MB = 384;
const CHILD_TIMEOUT_MS = 30 * 60_000;
/** 子进程每次最多花这么久下载归档（BTC 一天约 40 MB、30 秒） */
const ARCHIVE_BUDGET_MS = 4 * 60_000;

const g = globalThis as unknown as { __slRange?: NodeJS.Timeout; __slRangeBusy?: boolean; __slRangeChild?: boolean; __slResearch?: boolean };

const due = (key: string, everySec: number) => Date.now() / 1000 - Number(getState(`job.${key}`) || 0) >= everySec;
const done = (key: string) => setState(`job.${key}`, String(Math.floor(Date.now() / 1000)));

/** 一轮：有新收盘的就推进，收集事件给提醒 */
export async function rangeRound(nowMs = Date.now()): Promise<RoundEvents[]> {
  const rounds: RoundEvents[] = [];
  const nowSec = Math.floor(nowMs / 1000);
  for (const coin of RANGE_COINS)
    for (const tf of RANGE_TFS) {
      const sec = TF_SECONDS[tf];
      const lin = currentLineage(coin, tf);
      // 上次算到的那根之后，已经又收盘了一根
      if (lin && lin.lastT + 2 * sec > nowSec) continue;
      try {
        const r = await advanceRange(coin, tf, { nowMs });
        if (r.created) logger.info("engine", `震荡智能开始计算：${coin} ${tf}`, { bars: r.bars, events: r.events.length, ms: r.ms, lineage: r.lineage });
        if (r.bars) rounds.push({ coin, tf, lineage: r.lineage, events: r.created ? [] : r.events });
      } catch (e) {
        logger.error("engine", `震荡智能推进失败：${coin} ${tf}`, { error: e });
        raiseAlert("job", "震荡智能推进失败", { 币: coin, 周期: tf, 错误: (e as Error).message });
      }
      await new Promise((r) => setImmediate(r));
    }
  return rounds;
}

async function tick() {
  if (g.__slRangeBusy) return;
  g.__slRangeBusy = true;
  try {
    const on = getSetting("range.enabled");
    const { startTradeFeed, stopTradeFeed } = await import("./tradefeed.ts");
    for (const coin of FP_COINS) (on ? startTradeFeed : stopTradeFeed)(coin);
    if (!on) return;
    const rounds = await rangeRound();
    if (rounds.length) {
      const { runRangeAlerts } = await import("./rangealert.ts");
      await runRangeAlerts(rounds).catch((e) => logger.error("system", "震荡智能提醒执行失败", { error: e }));
    }
    if (due("rangeVerify", DAY)) {
      for (const coin of RANGE_COINS)
        for (const tf of RANGE_TFS) {
          const v = verifyRange(coin, tf);
          if (v?.mismatches.length) raiseAlert("job", "震荡智能重放校验有差异", { 血统: v.lineage, 差异: v.mismatches.length, 第一条: JSON.stringify(v.mismatches[0]) });
        }
      done("rangeVerify");
    }
    // 归档回补没补完：每 10 分钟一次；补完后每天复核最近几天
    const complete = getState("range.archiveComplete") === "1";
    if (!g.__slRangeChild && !g.__slResearch && (complete ? due("rangeArchive", DAY / 2) : due("rangeArchive", 600))) {
      done("rangeArchive");
      void runRangeChild();
    }
  } catch (e) {
    logger.error("system", "震荡智能后台执行失败", { error: e });
  } finally {
    g.__slRangeBusy = false;
  }
}

function runRangeChild(): Promise<void> {
  g.__slRangeChild = true;
  const cli = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "cli.ts");
  const args = [`--max-old-space-size=${CHILD_HEAP_MB}`, "--no-warnings", "--experimental-strip-types", cli, "range-job"];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"], env: process.env });
    // 低优先级：别和页面请求、实时采集抢 CPU
    try {
      if (child.pid) os.setPriority(child.pid, 10);
    } catch {}
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
    const end = (ctx?: Record<string, unknown>) => {
      clearTimeout(timer);
      g.__slRangeChild = false;
      if (ctx) {
        logger.error("engine", "震荡智能维护子进程失败", { ...ctx, 用时秒: Math.round((Date.now() - t0) / 1000) });
        raiseAlert("job", "震荡智能维护子进程失败", ctx);
      }
      resolve();
    };
    child.on("error", (e) => end({ 错误: e.message }));
    child.on("exit", (code, signal) => end(code === 0 ? undefined : { 退出码: code, 信号: signal }));
  });
}

export function startRangeJobs() {
  if (g.__slRange) return;
  setTimeout(tick, 20_000);
  g.__slRange = setInterval(tick, ROUND_MS);
  g.__slRange.unref?.();
}

// ---------------------------------------------------------------- the child process (cli.ts range-job)

const dayStr = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/**
 * 这一天（UTC）是否还要从归档补 / 复核：不满 288 根、或还有不是归档来源的根。
 * 归档就是定稿：归档写入后对账不符（或 id 有缺口）标 partial 的根，再下载一次结果也一样，不再重补
 * （2026-11-29 服务器上 13 天各有 2–4 根对不上，每轮都重下这 13 天，回补永远“没补完”）。
 */
export function dayNeedsArchive(coin: string, dayStart: number): boolean {
  const bars = readFpBars(coin, dayStart, dayStart + DAY);
  return bars.length < 288 || bars.some((b) => b.origin !== "archive");
}

function smallCandles(coin: string, from: number, to: number): { bars: Candle[]; sec: number } {
  for (const [tf, sec] of [["5m", 300], ["15m", 900]] as const) {
    const bars = getDb()
      .prepare("SELECT t, o, h, l, c, v, tbv FROM candles WHERE coin = ? AND tf = ? AND source = ? AND t >= ? AND t < ? ORDER BY t")
      .all(coin, tf, PRIMARY_SOURCE, from, to) as Candle[];
    if (bars.length >= ((to - from) / sec) * 0.9) return { bars, sec };
  }
  return { bars: [], sec: 300 };
}

export interface ArchiveSyncResult {
  coin: string;
  days: number;
  missing: string[];
  revised: number;
  reconciled: number;
  mismatched: number;
  complete: boolean;
  /** 最近两天的归档还没发布（不算历史缺口，但要过一会儿再来取） */
  pending: boolean;
  ms: number;
}

/**
 * 归档回补 / 复核：从昨天往回到 `range.fpBackfillDays` 天，先补最近的（引擎用得到），每次最多 ARCHIVE_BUDGET_MS。
 * 写入后用同源 5 分钟（没有就 15 分钟）K 线对账，误差超过 `FP_MATCH_TOL` 的根改为 partial。
 */
export async function syncFootprintArchive(coin: string, opts: { budgetMs?: number; nowSec?: number; days?: number } = {}): Promise<ArchiveSyncResult> {
  const t0 = Date.now();
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const back = opts.days ?? getSetting("range.fpBackfillDays");
  const today = Math.floor(nowSec / DAY) * DAY;
  const out: ArchiveSyncResult = { coin, days: 0, missing: [], revised: 0, reconciled: 0, mismatched: 0, complete: true, pending: false, ms: 0 };
  for (let k = 1; k <= back; k++) {
    const day = today - k * DAY;
    if (!dayNeedsArchive(coin, day)) continue;
    if (Date.now() - t0 > (opts.budgetMs ?? ARCHIVE_BUDGET_MS)) {
      out.complete = false;
      break;
    }
    const r = await archiveDay(coin, dayStr(day));
    if (!r) {
      // 昨天的归档通常第二天才有：没出来不算缺
      if (k > 2) out.missing.push(dayStr(day));
      else out.pending = true;
      continue;
    }
    const prev = readFpBars(coin, day - 300, day)[0];
    const st = storeFp(coin, r.bars, "archive", (b, i) => {
      const before = i > 0 ? r.bars[i - 1] : prev && prev.lastId !== null ? { lastId: prev.lastId } : null;
      return completeness(b, before ? before.lastId : null);
    });
    out.revised += st.revised;
    const { bars, sec } = smallCandles(coin, day, day + DAY);
    const rec = reconcile(coin, bars, sec, true);
    out.reconciled += rec.length;
    out.mismatched += rec.filter((x) => x.volErr > FP_MATCH_TOL || (x.buyErr ?? 0) > FP_MATCH_TOL).length;
    out.days++;
    await new Promise((r) => setImmediate(r));
  }
  out.ms = Date.now() - t0;
  return out;
}

/** 对账容差变了：之前因对账不符标 partial 的那些天按现在的容差重新对账，返回改回 valid 的根数 */
export function rereconcile(coin: string): number {
  const d = getDb();
  const like = `${FP_MISMATCH}%`;
  const count = () => (d.prepare("SELECT COUNT(*) AS n FROM footprint_bars WHERE coin = ? AND source = ? AND status = 'partial' AND reason LIKE ?").get(coin, FP_SOURCE, like) as { n: number }).n;
  const before = count();
  const days = d.prepare("SELECT DISTINCT (t / 86400) * 86400 AS day FROM footprint_bars WHERE coin = ? AND source = ? AND status = 'partial' AND reason LIKE ?").all(coin, FP_SOURCE, like) as { day: number }[];
  for (const { day } of days) {
    const { bars, sec } = smallCandles(coin, day, day + DAY);
    reconcile(coin, bars, sec, true);
  }
  return before - count();
}

/** 子进程入口：归档回补 / 复核、清理 */
export async function runRangeMaintenance() {
  const res: ArchiveSyncResult[] = [];
  let complete = true;
  let pending = false;
  for (const coin of FP_COINS) {
    const r = await syncFootprintArchive(coin);
    res.push(r);
    complete &&= r.complete;
    pending ||= r.pending;
    setState(`range.backfill.${coin}`, JSON.stringify({ ...r, at: Date.now() }));
  }
  // 历史第一次补齐（只等最近两天的归档发布也算）：换足迹纪元，引擎用完整足迹从头算一条新血统（见 live.ts 的 fpEpoch）。
  // 只换这一次：之后每天零点到归档发布之间会短暂“没补完”，不能每天都从头重算
  if (complete && !getState("range.fpEpoch")) setState("range.fpEpoch", String(Math.floor(Date.now() / 1000)));
  // 对账容差变了（2026-11-29 1% → 3%）：等最近的归档也到了再重新对账，有改回完整的根就换纪元从头算一次
  if (complete && !pending && getState("range.fpTol") !== String(FP_MATCH_TOL)) {
    let restored = 0;
    for (const coin of FP_COINS) restored += rereconcile(coin);
    setState("range.fpTol", String(FP_MATCH_TOL));
    if (restored) {
      setState("range.fpEpoch", String(Math.floor(Date.now() / 1000)));
      logger.info("engine", "对账容差变了，足迹重新对账后从头重算", { restored, tol: FP_MATCH_TOL });
    }
  }
  // 还在等归档发布时按“没补完”记，后台每 10 分钟来取一次
  setState("range.archiveComplete", complete && !pending ? "1" : "0");
  const pruned = pruneFootprint(getSetting("range.fpKeepDays"));
  return { archive: res, pruned };
}

export const tfList = (): Timeframe[] => RANGE_TFS;
