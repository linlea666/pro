import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import type { Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import { getDb } from "../server/db.ts";
import { PRIMARY_SOURCE } from "../data/klines.ts";
import { fpLookup, footprintCoverage } from "../data/footprint.ts";
import { fundingHistory } from "../data/perp.ts";
import { ALGO_VERSION, configHash, FP_BUCKET, RANGE_RULES } from "./rules.ts";
import { rangeResearch, type RangeResearch } from "./research.ts";
import type { Candle } from "../types.ts";

/**
 * 回测运行与存储：一次运行 = 一个币 × 周期 × 参数 × 数据，实验 ID = 这些的 hash + 代码提交，
 * 报告存 range_backtests，逐笔交易存 range_backtest_trades（只留最近 20 次）。
 */

const KEEP_RUNS = 20;

function gitCommit(): string {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return process.env.SL_VERSION ?? "unknown";
  }
}

export function loadCandles(coin: string, tf: Timeframe, from?: number, to?: number): Candle[] {
  return (getDb()
    .prepare("SELECT t, o, h, l, c, v, tbv FROM candles WHERE coin = ? AND tf = ? AND source = ? AND t >= ? AND t <= ? ORDER BY t")
    .all(coin, tf, PRIMARY_SOURCE, from ?? 0, to ?? 4e9) as (Candle & { tbv: number | null })[]).map((r) => (r.tbv == null ? { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v } : r));
}

export interface BacktestParams {
  coin: string;
  tf: Timeframe;
  from?: number;
  to?: number;
  feePct?: number;
  slipPct?: number;
}

export function runBacktest(p: BacktestParams): { id: string; report: Omit<RangeResearch, "tradeList" | "warnList" | "boxList"> & { experiment: Record<string, unknown> } } {
  const candles = loadCandles(p.coin, p.tf, p.from, p.to);
  if (candles.length < 200) throw new Error(`K 线太少（${candles.length} 根）`);
  const sec = TF_SECONDS[p.tf];
  const first = candles[0].t, last = candles[candles.length - 1].t;
  const fpOf = FP_BUCKET[p.coin] ? fpLookup(p.coin, p.tf, first, last + sec) : () => null;
  const funding = fundingHistory(p.coin, last + sec, Math.ceil((last + sec - first) / 86400) + 1);
  const dataHash = createHash("sha256").update(`${candles.length}|${first}|${last}|${candles.reduce((a, c) => a + c.c, 0).toFixed(4)}|${JSON.stringify(FP_BUCKET[p.coin] ? footprintCoverage(p.coin) : null)}|${funding.length}`).digest("hex").slice(0, 10);
  const commit = gitCommit();
  const cfg = configHash();
  const id = createHash("sha256").update(`${p.coin}|${p.tf}|${cfg}|${dataHash}|${commit}|${p.feePct ?? 0.06}|${p.slipPct ?? 0.02}`).digest("hex").slice(0, 12);
  const res = rangeResearch({ coin: p.coin, tf: p.tf, candles, fpOf, funding, feePct: p.feePct, slipPct: p.slipPct });
  const { tradeList, warnList, boxList, ...summary } = res;
  const experiment = { id, coin: p.coin, tf: p.tf, algorithmVersion: ALGO_VERSION, configHash: cfg, dataHash, commit, source: PRIMARY_SOURCE, rules: RANGE_RULES, seed: 20261128, createdAt: new Date().toISOString() };
  const report = { ...summary, experiment };
  const d = getDb();
  d.transaction(() => {
    d.prepare("INSERT OR REPLACE INTO range_backtests (id, created_at, status, params, report, error) VALUES (?, ?, 'done', ?, ?, NULL)").run(id, Date.now(), JSON.stringify(p), JSON.stringify({ ...report, warnList, boxList }));
    d.prepare("DELETE FROM range_backtest_trades WHERE run_id = ?").run(id);
    const ins = d.prepare("INSERT INTO range_backtest_trades (run_id, k, data) VALUES (?, ?, ?)");
    tradeList.forEach((t, k) => ins.run(id, k, JSON.stringify(t)));
    const old = d.prepare("SELECT id FROM range_backtests ORDER BY created_at DESC LIMIT -1 OFFSET ?").all(KEEP_RUNS) as { id: string }[];
    for (const o of old) {
      d.prepare("DELETE FROM range_backtest_trades WHERE run_id = ?").run(o.id);
      d.prepare("DELETE FROM range_backtests WHERE id = ?").run(o.id);
    }
  })();
  return { id, report };
}

export function listBacktests(coin?: string, tf?: string) {
  const rows = getDb().prepare("SELECT id, created_at AS createdAt, status, params FROM range_backtests ORDER BY created_at DESC LIMIT 50").all() as { id: string; createdAt: number; status: string; params: string }[];
  return rows.map((r) => ({ ...r, params: JSON.parse(r.params) as BacktestParams })).filter((r) => (!coin || r.params.coin === coin) && (!tf || r.params.tf === tf));
}

export function readBacktest(id: string) {
  const r = getDb().prepare("SELECT id, created_at AS createdAt, status, params, report, error FROM range_backtests WHERE id = ?").get(id) as { id: string; createdAt: number; status: string; params: string; report: string | null; error: string | null } | undefined;
  return r ? { ...r, params: JSON.parse(r.params), report: r.report ? JSON.parse(r.report) : null } : null;
}

export function readBacktestTrades(id: string, offset = 0, limit = 500) {
  return (getDb().prepare("SELECT data FROM range_backtest_trades WHERE run_id = ? ORDER BY k LIMIT ? OFFSET ?").all(id, limit, offset) as { data: string }[]).map((r) => JSON.parse(r.data));
}
