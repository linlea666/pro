import type { Candle } from "../types.ts";
import { wilson } from "../ta/stats.ts";
import { MODEL_IDS, replay, type ModelId, type RangeSnap } from "./engine.ts";
import type { FpBar } from "./footprint.ts";
import { RANGE_RULES, type RangeRules } from "./rules.ts";
import type { Dir } from "./series.ts";

/**
 * 震荡智能的研究统计（PRD §9）。和页面同一个引擎（replay），只用当时已收盘的数据：
 * 1. 方向任务：同一批 R0 箱体、同一时点比较各模型 —— 成箱那根（可执行）、成箱后第 3 根（只算仍有效的箱体）、
 *    破前一根（事后诊断，不可执行）；
 * 2. 首次冻结预警（J0 足迹、J0t 主动买入量、LuxAlgo 原版首次 80 分）：同向 / 反向 / 超时 / 删失，
 *    限时准确率 = 同向 ÷（同向 + 反向 + 超时），方向条件命中率 = 同向 ÷（同向 + 反向），覆盖率 = 有预警的箱 ÷ 已结束的箱；
 * 3. 可执行回测：预警收盘后下一根开盘进，结算 / 取消观察 / 突破后下一根开盘出；手续费 + 双边滑点 + 实际资金费；
 *    R = 入场时 1 倍 ATR；对照 = 同币同周期同方向同持有根数的随机入场（项目统一口径）。
 * 切分：按时间 60 / 20 / 20（训练 / 验证 / 测试），边界之后 purge 根内成箱的不算；多数方向基准只用训练段确定。
 */

export interface BoxRecord {
  boxId: number;
  formedIdx: number;
  endIdx: number | null;
  /** 收盘越界的方向；null = 到数据末尾还没结束（删失） */
  actual: 1 | -1 | null;
  initial: Record<ModelId, Dir>;
  prior: Record<ModelId, Dir> | null;
  fixed: Record<ModelId, Dir> | null;
  split: Split | null;
}

export type Split = "train" | "valid" | "test";
export type WarnModel = "J0" | "J0t" | "LUX";

export interface WarnRecord {
  model: WarnModel;
  boxId: number | null;
  idx: number;
  dir: 1 | -1;
  score: number | null;
  /** 2 同向，3 反向，4 超时，null 删失（数据到头还没结算） */
  outcome: 2 | 3 | 4 | null;
  lead: number | null;
  cancelIdx: number | null;
  resolveIdx: number | null;
  split: Split | null;
}

export interface Trade {
  model: WarnModel;
  dir: 1 | -1;
  entryIdx: number;
  exitIdx: number;
  entryT: number;
  exitT: number;
  entry: number;
  exit: number;
  /** 净收益 %（1 倍、含费、滑点、资金费） */
  retPct: number;
  fundingPct: number | null;
  r: number;
  maePct: number;
  mfePct: number;
  bars: number;
  split: Split | null;
  exitReason: string;
}

export interface ResearchInput {
  coin: string;
  tf: string;
  candles: Candle[];
  fpOf?: (t: number) => FpBar | null;
  /** 已结算资金费（时刻 + 费率），按时间排序；没有的那段回测标“未含资金费” */
  funding?: { t: number; rate: number }[];
  rules?: RangeRules;
  feePct?: number;
  slipPct?: number;
  landmark?: number;
  seed?: number;
}

const tally = () => ({ n: 0, predicted: 0, correct: 0, missing: 0, abstain: 0, up: { n: 0, hit: 0 }, down: { n: 0, hit: 0 } });
type Tally = ReturnType<typeof tally>;

function addTally(t: Tally, dir: Dir, actual: 1 | -1) {
  t.n++;
  if (dir === null) t.missing++;
  else if (dir === 0) t.abstain++;
  else {
    t.predicted++;
    if (dir === actual) t.correct++;
    const side = dir === 1 ? t.up : t.down;
    side.n++;
    if (dir === actual) side.hit++;
  }
}

const rate = (k: number, n: number) => (n ? Math.round((1000 * k) / n) / 10 : null);
const ci = (k: number, n: number) => (n ? wilson(k, n).map((x) => Math.round(x * 10) / 10) : null);

/** 简单可复现的随机数（mulberry32） */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const r2 = (x: number | null) => (x == null ? null : Math.round(x * 100) / 100);

/** 一笔 1 倍交易：开盘价成交、双边滑点、按入场名义本金扣双边手续费，持有期间按实际结算的资金费 */
export function tradeReturn(dir: 1 | -1, entryRaw: number, exitRaw: number, feePct: number, slipPct: number, fundingRates: number[] | null): { retPct: number; fundingPct: number | null } {
  const en = entryRaw * (1 + (dir * slipPct) / 100);
  const ex = exitRaw * (1 - (dir * slipPct) / 100);
  const gross = (dir * (ex - en)) / entryRaw;
  const fees = ((feePct / 100) * (en + ex)) / entryRaw;
  // 多头付正费率，空头收；名义按入场价近似
  const fund = fundingRates ? -dir * fundingRates.reduce((a, b) => a + b, 0) : null;
  return { retPct: 100 * (gross - fees + (fund ?? 0)), fundingPct: fund === null ? null : 100 * fund };
}

export function rangeResearch(inp: ResearchInput) {
  const rules = inp.rules ?? RANGE_RULES;
  const c = inp.candles;
  const feePct = inp.feePct ?? 0.06, slipPct = inp.slipPct ?? 0.02;
  const landmark = inp.landmark ?? 3;
  const purge = 3 * rules.n + rules.forecastN;
  const r = replay(c, inp.fpOf ?? (() => null), rules);
  const snaps: RangeSnap[] = r.snaps;
  const N = c.length;
  const cut1 = Math.floor(N * 0.6), cut2 = Math.floor(N * 0.8);
  const splitOf = (i: number): Split | null =>
    i < cut1 ? "train" : i < cut1 + purge ? null : i < cut2 ? "valid" : i < cut2 + purge ? null : "test";

  // 箱体记录
  const boxes: BoxRecord[] = [];
  let cur: BoxRecord | null = null;
  for (let i = 0; i < N; i++) {
    const s = snaps[i];
    if (s.ev === 1) {
      cur = { boxId: s.boxId!, formedIdx: i, endIdx: null, actual: null, initial: { ...s.models }, prior: null, fixed: null, split: splitOf(i) };
      boxes.push(cur);
    }
    if (!cur) continue;
    if (s.active && s.boxId === cur.boxId && i - cur.formedIdx === landmark) cur.fixed = { ...s.models };
    if ((s.ev === 2 || s.ev === -2) && s.boxId === cur.boxId) {
      cur.endIdx = i;
      cur.actual = s.ev === 2 ? 1 : -1;
      cur.prior = i > 0 && snaps[i - 1].active ? { ...snaps[i - 1].models } : null;
      cur = null;
    }
  }
  const closed = boxes.filter((b) => b.actual !== null);

  // 方向任务：每个模型 × 三个时点 × 切分
  type Point = "initial" | "fixed" | "prior";
  const dirTable = (subset: BoxRecord[]) => {
    const out: Record<string, Record<Point, Tally & { rate: number | null; ci: number[] | null; coverage: number | null; pairedN: number; pairedDiff: number | null }>> = {};
    for (const m of MODEL_IDS) {
      out[m] = {} as never;
      for (const p of ["initial", "fixed", "prior"] as Point[]) {
        const t = tally();
        let pairedN = 0, pairedDiff = 0;
        const elig = subset.filter((b) => b[p] !== null);
        for (const b of elig) {
          const d = b[p]![m];
          addTally(t, d, b.actual!);
          const base = b[p]!.A;
          if ((d === 1 || d === -1) && (base === 1 || base === -1)) {
            pairedN++;
            pairedDiff += (d === b.actual ? 1 : 0) - (base === b.actual ? 1 : 0);
          }
        }
        out[m][p] = { ...t, rate: rate(t.correct, t.predicted), ci: ci(t.correct, t.predicted), coverage: rate(t.predicted, t.n), pairedN, pairedDiff: pairedN ? r2((100 * pairedDiff) / pairedN) : null };
      }
    }
    return out;
  };
  const trainClosed = closed.filter((b) => b.split === "train");
  const upShare = trainClosed.length ? trainClosed.filter((b) => b.actual === 1).length / trainClosed.length : null;
  const majority = upShare == null ? null : upShare >= 0.5 ? 1 : -1;
  const majorityHit = (subset: BoxRecord[]) => (majority == null || !subset.length ? null : rate(subset.filter((b) => b.actual === majority).length, subset.length));

  // 冻结预警
  const warns: WarnRecord[] = [];
  const open = new Map<string, WarnRecord>();
  const idxOf = new Map(snaps.map((s, i) => [s.t, i]));
  for (const e of r.events) {
    const idx = idxOf.get(e.t)!;
    if (e.type === "warn_up" || e.type === "warn_down") {
      const w: WarnRecord = { model: e.model!, boxId: e.boxId, idx, dir: e.type === "warn_up" ? 1 : -1, score: Number(e.data.score), outcome: null, lead: null, cancelIdx: null, resolveIdx: null, split: splitOf(idx) };
      warns.push(w);
      open.set(`${e.model}|${e.boxId}`, w);
    } else if (e.type === "warn_cancel") {
      const w = open.get(`${e.model}|${e.boxId}`);
      if (w && w.cancelIdx === null) w.cancelIdx = idx;
    } else if (e.type === "warn_hit" || e.type === "warn_wrong" || e.type === "warn_timeout") {
      const w = open.get(`${e.model}|${e.boxId}`);
      if (w) {
        w.outcome = e.type === "warn_hit" ? 2 : e.type === "warn_wrong" ? 3 : 4;
        w.lead = e.type === "warn_timeout" ? null : Number(e.data.lead);
        w.resolveIdx = idx;
      }
    }
  }
  // LuxAlgo 原版：首次 80 分冻结的方向，按独立箱体逐根重放结果（replay 的 luxWarns 不带时点，这里从快照重建）
  for (let i = 1; i < N; i++) {
    const a = snaps[i - 1].lux, b = snaps[i].lux;
    if (b.frozen !== 0 && b.active && (a.frozen === 0 || !a.active || a.hi !== b.hi || a.lo !== b.lo)) {
      // 新冻结：在 i 收盘
      const w: WarnRecord = { model: "LUX", boxId: null, idx: i, dir: b.frozen, score: b.score, outcome: null, lead: null, cancelIdx: null, resolveIdx: null, split: splitOf(i) };
      for (let k = i + 1; k < N && k - i <= rules.forecastN; k++) {
        const x = c[k].c;
        if (x > b.hi! || x < b.lo!) {
          w.outcome = (x > b.hi! ? 1 : -1) === w.dir ? 2 : 3;
          w.lead = k - i;
          w.resolveIdx = k;
          break;
        }
        if (k - i === rules.forecastN) {
          w.outcome = 4;
          w.resolveIdx = k;
        }
      }
      warns.push(w);
    }
  }
  const luxFinal = { n: r.luxBoxes.length, final: r.luxBoxes.filter((x) => x.finalDir === x.actual).length, prior: r.luxBoxes.filter((x) => x.priorDir === x.actual).length, priorN: r.luxBoxes.filter((x) => x.priorDir !== null).length };

  const warnTable = (model: WarnModel, subset: WarnRecord[], closedN: number) => {
    const ws = subset.filter((w) => w.model === model);
    const hit = ws.filter((w) => w.outcome === 2).length, wrong = ws.filter((w) => w.outcome === 3).length, timeout = ws.filter((w) => w.outcome === 4).length;
    const censored = ws.filter((w) => w.outcome === null).length;
    const leads = ws.filter((w) => w.lead != null).map((w) => w.lead!);
    const by = (d: 1 | -1) => {
      const x = ws.filter((w) => w.dir === d);
      const h = x.filter((w) => w.outcome === 2).length, wr = x.filter((w) => w.outcome === 3).length, to = x.filter((w) => w.outcome === 4).length;
      return { n: x.length, hit: h, wrong: wr, timeout: to, timed: rate(h, h + wr + to), conditional: rate(h, h + wr) };
    };
    return {
      issued: ws.length,
      hit,
      wrong,
      timeout,
      censored,
      cancelled: ws.filter((w) => w.cancelIdx !== null).length,
      timedAccuracy: rate(hit, hit + wrong + timeout),
      timedCi: ci(hit, hit + wrong + timeout),
      conditional: rate(hit, hit + wrong),
      conditionalCi: ci(hit, hit + wrong),
      coverage: model === "LUX" ? null : rate(new Set(ws.map((w) => w.boxId)).size, closedN),
      leadMean: r2(mean(leads)),
      leadMedian: median(leads),
      up: by(1),
      down: by(-1),
      exploratory: hit + wrong + timeout < 30,
    };
  };

  // 可执行回测
  const atrAt = snaps.map((s) => s.atr);
  const fund = inp.funding ?? [];
  const fundFrom = fund.length ? fund[0].t : Infinity;
  const tfSec = N > 1 ? c[1].t - c[0].t : 3600;
  const fundingBetween = (t0: number, t1: number): number[] | null => {
    if (t0 < fundFrom) return null;
    return fund.filter((f) => f.t > t0 && f.t <= t1).map((f) => f.rate);
  };
  const simulate = (model: WarnModel, dir: 1 | -1, signalIdx: number, exitSignalIdx: number, reason: string): Trade | null => {
    const ei = signalIdx + 1, xi = Math.min(N - 1, exitSignalIdx + 1);
    if (ei >= N || xi <= ei) return null;
    const entry = c[ei].o, exit = c[xi].o;
    let mae = 0, mfe = 0;
    for (let k = ei; k < xi; k++) {
      const worst = dir === 1 ? c[k].l : c[k].h, best = dir === 1 ? c[k].h : c[k].l;
      mae = Math.max(mae, Math.max(0, (-dir * (worst - entry)) / entry) * 100);
      mfe = Math.max(mfe, Math.max(0, (dir * (best - entry)) / entry) * 100);
    }
    const f = fundingBetween(c[ei].t, c[xi].t);
    const { retPct, fundingPct } = tradeReturn(dir, entry, exit, feePct, slipPct, f);
    const atr = atrAt[signalIdx];
    return { model, dir, entryIdx: ei, exitIdx: xi, entryT: c[ei].t, exitT: c[xi].t, entry, exit, retPct: r2(retPct)!, fundingPct: fundingPct == null ? null : Math.round(fundingPct * 1e4) / 1e4, r: atr ? r2(((retPct / 100) * entry) / atr)! : 0, maePct: r2(mae)!, mfePct: r2(mfe)!, bars: xi - ei, split: splitOf(signalIdx), exitReason: reason };
  };
  const trades: Trade[] = [];
  for (const model of ["J0", "J0t", "LUX"] as WarnModel[]) {
    let busyUntil = -1;
    for (const w of warns.filter((x) => x.model === model).sort((a, b) => a.idx - b.idx)) {
      if (w.idx <= busyUntil) continue; // 一个模型同时只持有一笔
      // 出场信号：取消观察、结算、或箱体结束，取最早的
      const box = boxes.find((b) => b.boxId === w.boxId);
      const cands = [w.cancelIdx, w.resolveIdx, box?.endIdx ?? null].filter((x): x is number => x !== null && x >= w.idx);
      if (!cands.length) continue; // 删失：数据到头还没结束
      const x = Math.min(...cands);
      const reason = x === w.cancelIdx ? "取消观察" : x === w.resolveIdx ? (w.outcome === 4 ? "超时" : "结算") : "箱体结束";
      const t = simulate(model, w.dir, w.idx, x, reason);
      if (t) {
        trades.push(t);
        busyUntil = t.exitIdx;
      }
    }
  }

  // 各方向模型的成箱交易（Pine“回测与评分”的口径）：成箱收盘后下一根开盘按模型方向进，收盘突破后下一根开盘出，最长 holdBars 根
  const holdBars = 20;
  const modelTrades: Record<string, Trade[]> = {};
  for (const m of ["A", "B", "C", "D", "M2t", "M2", "M8"] as ModelId[]) {
    const ts: Trade[] = [];
    let busy = -1;
    for (const b of boxes) {
      const d = b.initial[m];
      if ((d !== 1 && d !== -1) || b.formedIdx <= busy) continue;
      const end = b.endIdx ?? N;
      const x = Math.min(end, b.formedIdx + holdBars);
      if (x >= N - 1) continue;
      const t = simulate("J0", d, b.formedIdx, x, x === b.endIdx ? "突破" : "到期");
      if (t) {
        ts.push({ ...t, model: m as never });
        busy = t.exitIdx;
      }
    }
    modelTrades[m] = ts;
  }

  // 随机对照：同方向、同持有根数，在全部 K 线里随机挑入场（每笔 20 个），同样扣成本
  const rand = rng(inp.seed ?? 20261128);
  const controlR = (t: Trade) => {
    const rs: number[] = [];
    for (let k = 0; k < 20; k++) {
      const ei = 1 + Math.floor(rand() * (N - t.bars - 2));
      const xi = ei + t.bars;
      const atr = atrAt[ei - 1];
      if (!atr) continue;
      const f = fundingBetween(c[ei].t, c[xi].t);
      const { retPct } = tradeReturn(t.dir, c[ei].o, c[xi].o, feePct, slipPct, f);
      rs.push(((retPct / 100) * c[ei].o) / atr);
    }
    return mean(rs) ?? 0;
  };
  const tradeStats = (ts: Trade[]) => {
    if (!ts.length) return { n: 0 };
    let eq = 1, peak = 1, dd = 0, gain = 0, loss = 0;
    for (const t of ts) {
      eq *= 1 + t.retPct / 100;
      peak = Math.max(peak, eq);
      dd = Math.max(dd, 100 * (1 - eq / peak));
      if (t.retPct > 0) gain += t.retPct;
      else loss -= t.retPct;
    }
    const rs = ts.map((t) => t.r);
    const ctrl = ts.map(controlR);
    const edges = rs.map((x, i) => x - ctrl[i]);
    const m = mean(edges)!;
    const sd = Math.sqrt(edges.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, edges.length - 1));
    // 按月分块的 bootstrap（描述稳定性，不当显著性检验）
    const months = new Map<string, number[]>();
    ts.forEach((t, i) => {
      const k = new Date(t.entryT * 1000).toISOString().slice(0, 7);
      if (!months.has(k)) months.set(k, []);
      months.get(k)!.push(edges[i]);
    });
    const blocks = [...months.values()];
    const boots: number[] = [];
    const br = rng(7);
    for (let b = 0; b < 500 && blocks.length > 1; b++) {
      const pick: number[] = [];
      for (let k = 0; k < blocks.length; k++) pick.push(...blocks[Math.floor(br() * blocks.length)]);
      boots.push(mean(pick)!);
    }
    boots.sort((a, b) => a - b);
    return {
      n: ts.length,
      winRate: rate(ts.filter((t) => t.retPct > 0).length, ts.length),
      meanPct: r2(mean(ts.map((t) => t.retPct))),
      totalPct: r2(100 * (eq - 1)),
      maxDrawdownPct: r2(dd),
      profitFactor: loss > 0 ? r2(gain / loss) : null,
      meanR: r2(mean(rs)),
      controlR: r2(mean(ctrl)),
      edgeR: r2(m),
      t: edges.length > 1 && sd > 0 ? r2(m / (sd / Math.sqrt(edges.length))) : null,
      bootCi: boots.length ? [r2(boots[Math.floor(boots.length * 0.025)]), r2(boots[Math.floor(boots.length * 0.975)])] : null,
      maeMeanPct: r2(mean(ts.map((t) => t.maePct))),
      mfeMeanPct: r2(mean(ts.map((t) => t.mfePct))),
      fundingMissing: ts.filter((t) => t.fundingPct === null).length,
      up: ts.filter((t) => t.dir === 1).length,
      down: ts.filter((t) => t.dir === -1).length,
    };
  };

  const splits: (Split | "all")[] = ["all", "train", "valid", "test"];
  const pick = <T extends { split: Split | null }>(xs: T[], s: Split | "all") => (s === "all" ? xs : xs.filter((x) => x.split === s));
  const firstHalf = (xs: Trade[]) => xs.filter((t) => t.entryIdx < N / 2);
  const secondHalf = (xs: Trade[]) => xs.filter((t) => t.entryIdx >= N / 2);

  return {
    coin: inp.coin,
    tf: inp.tf,
    bars: N,
    from: c[0]?.t ?? null,
    to: c[N - 1]?.t ?? null,
    cuts: { valid: c[cut1]?.t ?? null, test: c[cut2]?.t ?? null, purgeBars: purge },
    rules: { n: rules.n, sens: rules.sens, detector: rules.detector, forecastN: rules.forecastN, jointCut: rules.jointCut, landmark },
    cost: { feePct, slipPct, fundingFrom: Number.isFinite(fundFrom) ? fundFrom : null },
    boxes: { all: boxes.length, closed: closed.length, censored: boxes.length - closed.length, up: closed.filter((b) => b.actual === 1).length, down: closed.filter((b) => b.actual === -1).length, fixedEligible: closed.filter((b) => b.fixed).length },
    majority: { trainUpShare: upShare == null ? null : r2(100 * upShare), dir: majority, hit: Object.fromEntries(splits.map((s) => [s, majorityHit(pick(closed, s))])) },
    direction: Object.fromEntries(splits.map((s) => [s, dirTable(pick(closed, s))])),
    warnings: Object.fromEntries(splits.map((s) => [s, Object.fromEntries((["J0", "J0t", "LUX"] as WarnModel[]).map((m) => [m, warnTable(m, pick(warns, s), pick(closed, s).length)]))])),
    lux: { boxes: luxFinal.n, finalColour: rate(luxFinal.final, luxFinal.n), prior: rate(luxFinal.prior, luxFinal.priorN), note: "最终云颜色含突破根，是事后图形复现，不是预测；破前一根是诊断" },
    trades: Object.fromEntries((["J0", "J0t", "LUX"] as WarnModel[]).map((m) => {
      const ts = trades.filter((t) => t.model === m);
      return [m, { all: tradeStats(ts), train: tradeStats(pick(ts, "train")), valid: tradeStats(pick(ts, "valid")), test: tradeStats(pick(ts, "test")), firstHalf: tradeStats(firstHalf(ts)), secondHalf: tradeStats(secondHalf(ts)) }];
    })),
    modelTrades: Object.fromEntries(Object.entries(modelTrades).map(([m, ts]) => [m, { all: tradeStats(ts), test: tradeStats(pick(ts, "test")), firstHalf: tradeStats(firstHalf(ts)), secondHalf: tradeStats(secondHalf(ts)) }])),
    tradeList: [...trades, ...Object.values(modelTrades).flat()],
    warnList: warns.map((w) => ({ ...w, t: c[w.idx]?.t ?? null })),
    boxList: boxes.map((b) => ({ boxId: b.boxId, formedT: c[b.formedIdx].t, endT: b.endIdx != null ? c[b.endIdx].t : null, actual: b.actual, split: b.split, initial: b.initial, fixed: b.fixed, prior: b.prior })),
  };
}

export type RangeResearch = ReturnType<typeof rangeResearch>;
