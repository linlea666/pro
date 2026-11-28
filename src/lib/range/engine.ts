import type { Candle } from "../types.ts";
import { clvScore, newBox, stepBox, type BoxSt } from "./box.ts";
import { checkBar, distribute, profileOf, type FpBar } from "./footprint.ts";
import { startFollow, stepFollow, type FollowSt } from "./follow.ts";
import { newLux, stepLux, type LuxBoxResult, type LuxSt } from "./lux.ts";
import { RANGE_RULES, type RangeRules } from "./rules.ts";
import { direction, median, newRma, pushRma, trueRange, type Dir, type Rma } from "./series.ts";
import { newWarn, stepWarn, type Outcome, type WarnSt } from "./warn.ts";

/**
 * 震荡智能 V4.0 的逐根状态机（Pine V3.3 主体的移植）。只喂已收盘 K 线；`step` 改写传入的状态并返回这根的快照和事件，
 * 状态是普通对象，可以 JSON 序列化当 checkpoint，恢复后接着 `step` 和一次跑完结果相同（测试锁定）。
 *
 * 足迹按开盘时刻由调用方给（`fpOf`），状态里只存时刻；没有足迹时足迹类模型为 null（缺数），K 线和 tbv 基线照跑。
 */

export const MODEL_IDS = ["A", "B", "C", "D", "M2", "M3", "M4", "M4p", "M5", "M7", "M8", "M9", "M10", "M11", "M2t"] as const;
export type ModelId = (typeof MODEL_IDS)[number];
export const MODEL_NAME: Record<ModelId, string> = {
  A: "A·CLV",
  B: "B·实体",
  C: "C·位置",
  D: "D·共识",
  M2: "M2·足迹",
  M3: "M3·持续",
  M4: "M4·位置",
  M4p: "M4p·POC",
  M5: "M5·吸收",
  M7: "M7·组合",
  M8: "M8·区内",
  M9: "M9·堆叠",
  M10: "M10·吸收增强",
  M11: "M11·局部",
  M2t: "M2t·主动买入量（新候选）",
};
/** 需要逐笔足迹的模型；其余只用 K 线（M2t 用 K 线自带的主动买入量） */
export const FP_MODELS: ModelId[] = ["M2", "M3", "M4", "M4p", "M5", "M7", "M8", "M9", "M10", "M11"];

export type EventType =
  | "box_formed"
  | "break_up"
  | "break_down"
  | "sweep_up"
  | "sweep_down"
  | "double_sweep"
  | "near_top"
  | "near_bottom"
  | "absorb_sell"
  | "absorb_buy"
  | "warn_up"
  | "warn_down"
  | "warn_cancel"
  | "warn_hit"
  | "warn_wrong"
  | "warn_timeout"
  | "retest"
  | "follow_invalid"
  | "follow_end"
  | "buffer_confirmed"
  | "failed3";

export interface RangeEvent {
  /** 这根 K 线的开盘时刻 */
  t: number;
  type: EventType;
  /** 所属箱体（成箱那根的开盘时刻） */
  boxId: number;
  /** 同一箱体里的序号，和 type 一起做唯一键 */
  seq: number;
  /** 预警事件属于哪个状态机：J0 足迹 / J0t 主动买入量 */
  model?: "J0" | "J0t";
  dir?: 1 | -1;
  price: number;
  data: Record<string, number | string | boolean | null>;
}

interface BarRec {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  tbv: number | null;
  tr: number;
  usable: boolean;
  reason: 0 | 1 | 2 | 3;
  delta: number;
  total: number;
  buy: number;
  sell: number;
  stackBuy: number;
  stackSell: number;
  body: number;
  clvSigned: number;
  lxSigned: number;
}

interface FpAcc {
  validCount: number;
  bought: number;
  sold: number;
  sumBody: number;
  tbBought: number;
  tbSold: number;
  tbCount: number;
  flowBins: number[];
  deltaBins: number[];
  upperSamples: number[];
  lowerSamples: number[];
  inUpperSamples: number[];
  inLowerSamples: number[];
  outsideQty: number;
  outsideDelta: number;
  sumTopQ: number;
  sumTopD: number;
  sumLowQ: number;
  sumLowD: number;
  lastSeller: number | null;
  lastBuyer: number | null;
  lastSellerNew: number | null;
  lastBuyerNew: number | null;
  sellerReady: boolean;
  buyerReady: boolean;
  sameLxDelta: number | null;
}

export interface RangeState {
  v: 1;
  i: number;
  hist: BarRec[];
  atr: Rma;
  atrShort: Rma;
  atrLong: Rma;
  atrLux: Rma;
  prevAtr: number | null;
  box: BoxSt;
  base: BoxSt;
  acc: FpAcc;
  j0: WarnSt;
  j0t: WarnSt;
  follows: FollowSt[];
  fail: { brokeIx: number | null; waiting: boolean; hi: number | null; lo: number | null; boxId: number | null };
  lux: LuxSt;
  prevSh: boolean;
  prevSl: boolean;
  prevUpper: boolean;
  prevLower: boolean;
  seq: Record<string, number>;
}

export interface WarnView {
  raw: Dir;
  run: number;
  score: number | null;
  data: boolean;
  frozen: 0 | 1 | -1;
  outcome: Outcome;
  invalid: boolean;
  at: number | null;
  price: number | null;
  frozenScore: number | null;
  /** 冻结后还剩几根有效期（待定时） */
  left: number | null;
  stage: string;
  risk: string;
}

export interface RangeSnap {
  t: number;
  c: number;
  ev: 0 | 1 | 2 | -2;
  active: boolean;
  boxId: number | null;
  hi: number | null;
  lo: number | null;
  mid: number | null;
  age: number;
  locationPct: number | null;
  widthPct: number | null;
  zone: string;
  atr: number | null;
  er: number | null;
  comp: number | null;
  clvScore: number | null;
  quality: number | null;
  readiness: number | null;
  coverage: number | null;
  tbCoverage: number | null;
  flow: number | null;
  tbFlow: number | null;
  recentFlow: number | null;
  tbRecentFlow: number | null;
  insideFlow: number | null;
  outsideFlow: number | null;
  outsideShare: number | null;
  topFlow: number | null;
  lowFlow: number | null;
  profileOK: boolean;
  poc: number | null;
  vaLow: number | null;
  vaHigh: number | null;
  bins: number[] | null;
  binDeltas: number[] | null;
  conservation: number | null;
  barUsable: boolean;
  barReason: 0 | 1 | 2 | 3;
  barDelta: number | null;
  barTotal: number | null;
  volMatch: number | null;
  valid100: number;
  stackBuy: number;
  stackSell: number;
  upSamples: number;
  lowSamples: number;
  riskText: string;
  sh: boolean;
  sl: boolean;
  models: Record<ModelId, Dir>;
  j0: WarnView;
  j0t: WarnView;
  sameLxDir: Dir;
  sameLxScore: number | null;
  lux: { active: boolean; hi: number | null; lo: number | null; dir: Dir; score: number | null; frozen: 0 | 1 | -1 };
  follow: { boxId: number; side: 1 | -1; state: number; high: number; low: number; atr: number | null; buffered: boolean; at: number } | null;
  riskLong: number | null;
  riskShort: number | null;
  ref: { res: number | null; sup: number | null; res2: number | null; sup2: number | null } | null;
  /** R0 对照引擎（当前引擎不是 R0 时） */
  baseEv: 0 | 1 | 2 | -2;
}

export interface StepResult {
  snap: RangeSnap;
  events: RangeEvent[];
  /** 这根结束的 Lux 原版箱体（研究用） */
  luxClosed: LuxBoxResult | null;
  luxResolved: { resolved: "hit" | "wrong" | "timeout"; lead: number | null; frozen: 1 | -1 } | null;
}

const newAcc = (rows: number): FpAcc => ({
  validCount: 0,
  bought: 0,
  sold: 0,
  sumBody: 0,
  tbBought: 0,
  tbSold: 0,
  tbCount: 0,
  flowBins: new Array(rows).fill(0),
  deltaBins: new Array(rows).fill(0),
  upperSamples: [],
  lowerSamples: [],
  inUpperSamples: [],
  inLowerSamples: [],
  outsideQty: 0,
  outsideDelta: 0,
  sumTopQ: 0,
  sumTopD: 0,
  sumLowQ: 0,
  sumLowD: 0,
  lastSeller: null,
  lastBuyer: null,
  lastSellerNew: null,
  lastBuyerNew: null,
  sellerReady: false,
  buyerReady: false,
  sameLxDelta: null,
});

export function initState(rules: RangeRules = RANGE_RULES): RangeState {
  const n = rules.n;
  return {
    v: 1,
    i: -1,
    hist: [],
    atr: newRma(rules.atrN),
    atrShort: newRma(Math.max(2, Math.floor(n / 2))),
    atrLong: newRma(n * 3),
    atrLux: newRma(n),
    prevAtr: null,
    box: newBox(),
    base: newBox(),
    acc: newAcc(rules.rows),
    j0: newWarn(),
    j0t: newWarn(),
    follows: [],
    fail: { brokeIx: null, waiting: false, hi: null, lo: null, boxId: null },
    lux: newLux(),
    prevSh: false,
    prevSl: false,
    prevUpper: false,
    prevLower: false,
    seq: {},
  };
}

const histLen = (r: RangeRules) => Math.max(3 * r.n, 100, r.refN + 2 * r.pivotN + 2) + 2;

/** 最近 k 根（含这根，从旧到新） */
function last(h: BarRec[], k: number): BarRec[] | null {
  return h.length >= k ? h.slice(h.length - k) : null;
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const pushCapped = (arr: number[], x: number, cap: number) => {
  arr.push(x);
  if (arr.length > cap) arr.shift();
};

export function step(st: RangeState, c: Candle, fpOf: (t: number) => FpBar | null, rules: RangeRules = RANGE_RULES): StepResult {
  const r = rules;
  const n = r.n;
  st.i += 1;
  const i = st.i;
  const prev = st.hist.length ? st.hist[st.hist.length - 1] : null;
  const fp = fpOf(c.t);
  const q = checkBar(fp, r.rowBudget, r.imbalanceX);
  const range = c.h - c.l;
  const clv = range > 0 ? (2 * c.c - c.h - c.l) / range : 0;
  const rec: BarRec = {
    t: c.t,
    o: c.o,
    h: c.h,
    l: c.l,
    c: c.c,
    v: c.v,
    tbv: c.tbv ?? null,
    tr: trueRange(c.h, c.l, prev ? prev.c : null),
    usable: q.usable,
    reason: q.reason,
    delta: q.usable ? fp!.buy - fp!.sell : 0,
    total: q.usable ? fp!.buy + fp!.sell : 0,
    buy: q.usable ? fp!.buy : 0,
    sell: q.usable ? fp!.sell : 0,
    stackBuy: q.stackBuy,
    stackSell: q.stackSell,
    body: c.v * (range > 0 ? (c.c - c.o) / range : 0),
    clvSigned: c.v * clv,
    lxSigned: c.c >= c.o ? c.v : -c.v,
  };
  st.hist.push(rec);
  if (st.hist.length > histLen(r)) st.hist.shift();
  const H = st.hist;

  // 指标
  const atrBefore = st.atr.val;
  const atr = pushRma(st.atr, rec.tr);
  const atrShort = pushRma(st.atrShort, rec.tr);
  const atrLong = pushRma(st.atrLong, rec.tr);
  const atrLux = pushRma(st.atrLux, rec.tr);
  const prevAtr = atrBefore; // atrLocal[1]
  st.prevAtr = prevAtr;
  const comp = atrShort !== null && atrLong !== null && atrLong > 0 ? atrShort / atrLong : null;
  const wn = last(H, n);
  const hh = wn ? Math.max(...wn.map((b) => b.h)) : null;
  const ll = wn ? Math.min(...wn.map((b) => b.l)) : null;
  let er: number | null = null;
  if (wn && i >= n - 1) {
    let path = 0;
    for (let k = 1; k < wn.length; k++) path += Math.abs(wn[k].c - wn[k - 1].c);
    er = path > 0 ? Math.abs(c.c - wn[0].c) / path : 0;
  }
  const sumV = wn ? sum(wn.map((b) => b.v)) : null;
  const sumD = wn ? sum(wn.map((b) => b.clvSigned)) : null;
  const boxIn = {
    i,
    t: c.t,
    n,
    close: c.c,
    high: c.h,
    low: c.l,
    hh,
    ll,
    atr,
    er,
    compression: comp,
    vol: c.v,
    signedVol: rec.clvSigned,
    sumV,
    sumD,
    missing: 0,
    highs: wn ? wn.map((b) => b.h) : [],
    lows: wn ? wn.map((b) => b.l) : [],
  };
  const bx = stepBox(st.box, boxIn, r.detector, r);
  const baseEv = r.detector === "R0" ? bx.event : stepBox(st.base, boxIn, "R0", r).event;
  const ev = bx.event;
  const b = st.box;
  const a = b.active;
  const hi = b.top, lo = b.bot;
  const boxId = b.id;

  const events: RangeEvent[] = [];
  const emit = (type: EventType, id: number | null, data: RangeEvent["data"] = {}, extra: Partial<RangeEvent> = {}) => {
    if (id === null) return;
    const key = `${id}`;
    st.seq[key] = (st.seq[key] ?? 0) + 1;
    events.push({ t: c.t, type, boxId: id, seq: st.seq[key], price: c.c, data, ...extra });
  };

  const mid = a ? (hi! + lo!) / 2 : null;
  const widthPct = a && lo! > 0 ? ((hi! - lo!) / lo!) * 100 : null;
  const locationPct = a && hi! > lo! ? (100 * (c.c - lo!)) / (hi! - lo!) : null;
  const upper = a && locationPct! >= 100 - r.edge;
  const lower = a && locationPct! <= r.edge;
  const zone = !a
    ? "无箱体"
    : locationPct! > 100
      ? "越过上沿"
      : locationPct! < 0
        ? "越过下沿"
        : upper
          ? "靠近压力"
          : lower
            ? "靠近支撑"
            : locationPct! >= 40 && locationPct! <= 60
              ? "中部"
              : locationPct! > 50
                ? "中上部"
                : "中下部";

  // 足迹逐根汇总（窗口内只算可用的根）
  const sumIf = (bars: BarRec[] | null, f: (x: BarRec) => number) => (bars ? sum(bars.map(f)) : 0);
  const wk = last(H, r.cvdN);
  const validN = sumIf(wn, (x) => (x.usable ? 1 : 0));
  const validK = sumIf(wk, (x) => (x.usable ? 1 : 0));
  const recentDelta = sumIf(wk, (x) => x.delta);
  const recentVol = sumIf(wk, (x) => x.total);
  const w100 = H.slice(-100);
  const valid100 = w100.filter((x) => x.usable).length;
  // tbv：交易所 K 线自带的主动买入量
  const tbOk = (x: BarRec) => x.tbv !== null && x.v > 0;
  const tbBuy = (x: BarRec) => (tbOk(x) ? x.tbv! : 0);
  const tbSell = (x: BarRec) => (tbOk(x) ? x.v - x.tbv! : 0);
  const tbValidK = sumIf(wk, (x) => (tbOk(x) ? 1 : 0));

  const A = st.acc;
  if (ev === 1) {
    A.validCount = validN;
    A.bought = sumIf(wn, (x) => x.buy);
    A.sold = sumIf(wn, (x) => x.sell);
    A.sumBody = sumIf(wn, (x) => x.body);
    A.tbBought = sumIf(wn, tbBuy);
    A.tbSold = sumIf(wn, tbSell);
    A.tbCount = sumIf(wn, (x) => (tbOk(x) ? 1 : 0));
  } else if (a) {
    A.validCount += rec.usable ? 1 : 0;
    A.bought += rec.buy;
    A.sold += rec.sell;
    A.sumBody += rec.body;
    A.tbBought += tbBuy(rec);
    A.tbSold += tbSell(rec);
    A.tbCount += tbOk(rec) ? 1 : 0;
  }
  const age = b.age;
  const coverage = a && age > 0 ? (100 * A.validCount) / age : null;
  const flow = a && coverage! >= r.minCoverage && A.bought + A.sold > 0 ? (100 * (A.bought - A.sold)) / (A.bought + A.sold) : null;
  const recentFlow = a && age >= r.cvdN && validK === r.cvdN && recentVol > 0 ? (100 * recentDelta) / recentVol : null;
  const tbCoverage = a && age > 0 ? (100 * A.tbCount) / age : null;
  const tbFlow = a && tbCoverage! >= r.minCoverage && A.tbBought + A.tbSold > 0 ? (100 * (A.tbBought - A.tbSold)) / (A.tbBought + A.tbSold) : null;
  const tbRecentV = sumIf(wk, (x) => (tbOk(x) ? x.v : 0));
  const tbRecentFlow = a && age >= r.cvdN && tbValidK === r.cvdN && tbRecentV > 0 ? (100 * sumIf(wk, (x) => tbBuy(x) - tbSell(x))) / tbRecentV : null;

  // 箱体分档（成箱那根把形成窗口一次性入账，之后每根只入这一根；突破那根不入账）
  let sellAbsNew = false, buyAbsNew = false, sellAbs = false, buyAbs = false;
  if (ev === 1) Object.assign(A, { ...newAcc(r.rows), validCount: A.validCount, bought: A.bought, sold: A.sold, sumBody: A.sumBody, tbBought: A.tbBought, tbSold: A.tbSold, tbCount: A.tbCount, sameLxDelta: A.sameLxDelta });
  if (a) {
    const span = hi! - lo!;
    const edgeW = (span * r.edge) / 100;
    const window = ev === 1 ? n : 1;
    for (let off = 0; off < window; off++) {
      const j = window - 1 - off;
      const bj = H[H.length - 1 - j];
      if (!bj || !bj.usable) continue;
      const fj = j === 0 ? fp : fpOf(bj.t);
      if (!fj) continue;
      const d = distribute(fj, lo!, hi!, r.edge, A.flowBins, A.deltaBins);
      A.outsideQty += d.external;
      A.outsideDelta += d.externalDelta;
      A.sumTopQ += d.innerTop;
      A.sumTopD += d.innerTopD;
      A.sumLowQ += d.innerLow;
      A.sumLowD += d.innerLowD;
      if (j === 0) {
        A.sellerReady = A.inUpperSamples.length >= r.absSamples;
        A.buyerReady = A.inLowerSamples.length >= r.absSamples;
        const rej = atr !== null ? r.absRejectAtr * atr : Infinity;
        sellAbsNew = A.sellerReady && d.innerTop > 0 && c.h >= hi! - edgeW && (d.innerTopD / d.innerTop) * 100 >= r.absRatio && d.innerTop >= median(A.inUpperSamples) * r.absVolX && c.h - c.c >= rej && c.c <= hi!;
        buyAbsNew = A.buyerReady && d.innerLow > 0 && c.l <= lo! + edgeW && (d.innerLowD / d.innerLow) * 100 <= -r.absRatio && d.innerLow >= median(A.inLowerSamples) * r.absVolX && c.c - c.l >= rej && c.c >= lo!;
      }
      if (d.innerTop > 0) pushCapped(A.inUpperSamples, d.innerTop, r.absPool);
      if (d.innerLow > 0) pushCapped(A.inLowerSamples, d.innerLow, r.absPool);
      const rej = atr !== null ? r.absRejectAtr * atr : Infinity;
      if (j === 0 && d.upperLocal > 0 && A.upperSamples.length >= r.legacyAbsSamples)
        sellAbs = d.upperDelta > 0 && d.upperLocal >= median(A.upperSamples) * r.absVolX && c.h - c.c >= rej && c.c <= hi!;
      if (j === 0 && d.lowerLocal > 0 && A.lowerSamples.length >= r.legacyAbsSamples)
        buyAbs = d.lowerDelta < 0 && d.lowerLocal >= median(A.lowerSamples) * r.absVolX && c.c - c.l >= rej && c.c >= lo!;
      if (d.upperLocal > 0) pushCapped(A.upperSamples, d.upperLocal, r.legacyAbsSamples);
      if (d.lowerLocal > 0) pushCapped(A.lowerSamples, d.lowerLocal, r.legacyAbsSamples);
    }
    if (sellAbs) A.lastSeller = i;
    if (buyAbs) A.lastBuyer = i;
    if (sellAbsNew) A.lastSellerNew = i;
    if (buyAbsNew) A.lastBuyerNew = i;
  }
  const binSum = sum(A.flowBins);
  const conservation = a ? binSum + A.outsideQty - A.bought - A.sold : null;
  const conservationD = a ? sum(A.deltaBins) + A.outsideDelta - A.bought + A.sold : null;
  const profileOK = flow !== null && binSum > 0 && Math.max(Math.abs(conservation!), Math.abs(conservationD!)) <= Math.max(1e-6, (A.bought + A.sold) * 1e-5);
  const prof = profileOK ? profileOf(A.flowBins, lo!, hi!, r.vaPct) : null;
  const insideFlow = profileOK ? (100 * sum(A.deltaBins)) / binSum : null;
  const outsideFlow = profileOK && A.outsideQty > 0 ? (100 * A.outsideDelta) / A.outsideQty : null;
  const outsideShare = profileOK && A.bought + A.sold > 0 ? (100 * A.outsideQty) / (A.bought + A.sold) : null;
  const topFlow = profileOK && A.sumTopQ > 0 ? (100 * A.sumTopD) / A.sumTopQ : null;
  const lowFlow = profileOK && A.sumLowQ > 0 ? (100 * A.sumLowD) / A.sumLowQ : null;

  // 评分（都是候选观察指标，不是概率）
  const quality = a && er !== null && comp !== null ? 100 * (0.6 * (1 - Math.min(er, 1)) + 0.4 * Math.max(0, 1 - Math.min(comp, 2) / 2)) : null;
  const readiness = a && recentFlow !== null && comp !== null ? 100 * (0.4 * Math.min(Math.abs(recentFlow) / 20, 1) + 0.35 * Math.min(Math.abs(locationPct! - 50) / 50, 1) + 0.25 * Math.max(0, 1 - Math.min(comp, 2) / 2)) : null;
  const within3 = (x: number | null) => x !== null && i - x < 3;
  const recentAbs = within3(A.lastSellerNew) || within3(A.lastBuyerNew);
  const sh = bx.sh, sl = bx.sl;
  const riskText = !a || !profileOK ? "待评估" : recentAbs ? "疑似吸收" : sh && sl ? "双扫" : sh || sl ? "边界扫荡" : !A.sellerReady || !A.buyerReady ? "边界样本不足" : "未触发候选风险";

  // 方向模型：null 缺数，0 有效但弃权
  const d0 = b.good && b.total > 0 ? b.delta : null;
  const v0 = b.total;
  const mA = direction(a && v0 > 0 && d0 !== null ? (100 * d0) / v0 : null, r.neutral);
  const mB = direction(a && d0 !== null && v0 > 0 ? (100 * A.sumBody) / v0 : null, r.neutral);
  const mC = direction(locationPct === null ? null : 2 * locationPct - 100, r.positionNeutral);
  const mD: Dir = mA === null || mB === null || mC === null ? null : mA + mB + mC >= 2 ? 1 : mA + mB + mC <= -2 ? -1 : 0;
  const mF = direction(flow, r.neutral);
  const rec5 = direction(recentFlow, r.neutral);
  const m3: Dir = mF === null || rec5 === null ? null : mF === rec5 ? mF : 0;
  const m4: Dir = mF === null ? null : (mF === 1 && c.c >= mid!) || (mF === -1 && c.c <= mid!) ? mF : 0;
  const mP: Dir = mF === null || !profileOK ? null : (mF === 1 && c.c >= prof!.poc) || (mF === -1 && c.c <= prof!.poc) ? mF : 0;
  const against = (mF === 1 && within3(A.lastSeller)) || (mF === -1 && within3(A.lastBuyer));
  const boundaryReady = A.validCount === age && (mF === 1 ? A.upperSamples.length >= r.legacyAbsSamples : mF === -1 ? A.lowerSamples.length >= r.legacyAbsSamples : true);
  const m5: Dir = mF === null || !boundaryReady ? null : against ? 0 : mF;
  const m7: Dir = m3 === null || mP === null || m5 === null ? null : m3 === mF && mP === mF && m5 === mF && m4 === mF ? mF : 0;
  const m8 = direction(insideFlow, r.neutral);
  const m9: Dir = mF === null || !rec.usable || validK !== r.cvdN ? null : (mF === 1 && rec.stackBuy >= r.stackMin && rec.stackBuy > rec.stackSell) || (mF === -1 && rec.stackSell >= r.stackMin && rec.stackSell > rec.stackBuy) ? mF : 0;
  const againstNew = (mF === 1 && within3(A.lastSellerNew)) || (mF === -1 && within3(A.lastBuyerNew));
  const m10: Dir = mF === null || A.validCount !== age || (mF === 1 && !A.sellerReady) || (mF === -1 && !A.buyerReady) ? null : againstNew ? 0 : mF;
  const localDir = direction(locationPct === null ? null : locationPct >= 50 ? topFlow : lowFlow, r.neutral);
  const m11: Dir = m8 === null || localDir === null ? null : m8 === localDir ? m8 : 0;
  const m2t = direction(tbFlow, r.neutral);
  const models: Record<ModelId, Dir> = { A: mA, B: mB, C: mC, D: mD, M2: mF, M3: m3, M4: m4, M4p: mP, M5: m5, M7: m7, M8: m8, M9: m9, M10: m10, M11: m11, M2t: m2t };

  // 同箱修正原版（成箱只计一次、突破根不入账），配对比较用
  const lxWindow = sumIf(wn, (x) => x.lxSigned);
  const lxRecentV = sumIf(wn, (x) => x.v);
  if (ev === 1) A.sameLxDelta = lxWindow;
  else if (a && A.sameLxDelta !== null) A.sameLxDelta += rec.lxSigned;
  const sameLxDir: Dir = a && A.sameLxDelta !== null && lxRecentV > 0 ? (A.sameLxDelta >= 0 ? 1 : -1) : null;
  const sameLxScore = a && A.sameLxDelta !== null && lxRecentV > 0 ? Math.min(100, (50 * age) / n + (50 * Math.abs(A.sameLxDelta)) / lxRecentV) : null;

  // V3.3 联合预警（J0：区内净量 + 近 5 根净量同向）和 tbv 变体（J0t：整段主动买入量 + 近 5 根）
  const shock = prevAtr !== null && prevAtr > 0 && rec.tr > prevAtr * r.shockAtr;
  const consistency = (raw: Dir, pos: number, neg: number) => (raw === 1 ? pos / r.cvdN : raw === -1 ? neg / r.cvdN : Math.max(pos, neg) / r.cvdN);
  const compScore = comp !== null ? Math.max(0, Math.min(1, (1.2 - comp) / 0.55)) : 0;
  const warnScore = (recent: number, cons: number) => 100 * (0.4 * Math.min(Math.abs(recent) / r.strengthFull, 1) + 0.3 * cons + 0.3 * compScore);

  const jInner = direction(insideFlow, r.jointNeutral);
  const jRecent = direction(recentFlow, r.jointNeutral);
  const jData = a && profileOK && coverage !== null && coverage >= r.minJointCoverage && validK === r.cvdN && recentFlow !== null && comp !== null;
  const jRaw: Dir = !jData ? null : jInner === jRecent ? jInner : 0;
  const jConflict = jData && (jInner === 1 || jInner === -1) && (jRecent === 1 || jRecent === -1) && jInner !== jRecent;
  const jPos = sumIf(wk, (x) => (x.usable && x.delta > 0 ? 1 : 0));
  const jNeg = sumIf(wk, (x) => (x.usable && x.delta < 0 ? 1 : 0));
  const jScore = jData ? warnScore(recentFlow!, consistency(jRaw, jPos, jNeg)) : null;
  const jAgainst = (jRaw === 1 && within3(A.lastSellerNew)) || (jRaw === -1 && within3(A.lastBuyerNew));
  const jBlocked = jAgainst || (r.shockFilter && shock) || (sh && sl);

  const tInner = direction(tbFlow, r.jointNeutral);
  const tRecent = direction(tbRecentFlow, r.jointNeutral);
  const tData = a && tbCoverage !== null && tbCoverage >= r.minJointCoverage && tbValidK === r.cvdN && tbRecentFlow !== null && comp !== null;
  const tRaw: Dir = !tData ? null : tInner === tRecent ? tInner : 0;
  const tConflict = tData && (tInner === 1 || tInner === -1) && (tRecent === 1 || tRecent === -1) && tInner !== tRecent;
  const tPos = sumIf(wk, (x) => (tbOk(x) && 2 * x.tbv! - x.v > 0 ? 1 : 0));
  const tNeg = sumIf(wk, (x) => (tbOk(x) && 2 * x.tbv! - x.v < 0 ? 1 : 0));
  const tScore = tData ? warnScore(tbRecentFlow!, consistency(tRaw, tPos, tNeg)) : null;
  const tBlocked = (r.shockFilter && shock) || (sh && sl);

  const runWarn = (w: WarnSt, model: "J0" | "J0t", raw: Dir, score: number | null, blocked: boolean, hasData: boolean, conflict: boolean, isAgainst: boolean): WarnView => {
    const o = stepWarn(w, { i, t: c.t, ev, active: a, raw, score, blocked, close: c.c, lxDir: sameLxDir }, r);
    const id = ev === 2 || ev === -2 || a ? boxId : null;
    if (o.resolved === 2 || o.resolved === 3 || o.resolved === 4)
      emit(o.resolved === 2 ? "warn_hit" : o.resolved === 3 ? "warn_wrong" : "warn_timeout", id, { lead: o.lead, frozen: w.frozen, at: w.atT }, { model, dir: w.frozen as 1 | -1 });
    if (o.cancel) emit("warn_cancel", id, { raw, blocked }, { model, dir: w.frozen as 1 | -1 });
    if (o.issued) emit(o.issued === 1 ? "warn_up" : "warn_down", id, { score: w.score, forecastN: r.forecastN, hi, lo }, { model, dir: o.issued });
    const risk = !a ? "—" : !hasData ? (model === "J0" ? "足迹缺数 / 覆盖不足" : "主动买入量缺数") : conflict ? "区内与近期流向冲突" : shock ? "异常波幅" : isAgainst ? "反向疑似吸收" : sh && sl ? "双扫" : model === "J0" && (!A.sellerReady || !A.buyerReady) ? "边界样本不足" : "未触发候选风险";
    const stage = !a
      ? ev === 2 ? "收盘上破" : ev === -2 ? "收盘下破" : "扫描中"
      : !hasData
        ? "数据不足"
        : w.outcome === 4
          ? "预警已超时"
          : w.outcome === 1 && w.invalid
            ? "预警失效 · 继续观察"
            : w.outcome === 1
              ? w.frozen === 1 ? "上破预警" : "下破预警"
              : conflict
                ? "流向分歧"
                : blocked
                  ? "风险过滤"
                  : raw === 1 || raw === -1
                    ? w.run >= r.persistN ? "突破观察" : "方向酝酿"
                    : "普通震荡";
    return {
      raw: a ? raw : null,
      run: w.run,
      score: a ? score : null,
      data: hasData,
      frozen: w.frozen,
      outcome: w.outcome,
      invalid: w.invalid,
      at: w.atT,
      price: w.price,
      frozenScore: w.score,
      left: w.outcome === 1 && w.at !== null ? r.forecastN - (i - w.at) : null,
      stage,
      risk,
    };
  };

  // 事件顺序：先结算旧的，再记这根的结构事件
  if (ev === 1) emit("box_formed", boxId, { hi, lo, width: widthPct, start: H[H.length - n]?.t ?? null, detector: r.detector });
  const j0 = runWarn(st.j0, "J0", jRaw, jScore, jBlocked, jData, jConflict, jAgainst);
  const j0t = runWarn(st.j0t, "J0t", tRaw, tScore, tBlocked, tData, tConflict, false);
  if (ev === 2 || ev === -2) emit(ev === 2 ? "break_up" : "break_down", boxId, { hi, lo, atr: prevAtr }, { dir: ev === 2 ? 1 : -1 });
  if (a && ev !== 1) {
    if (sh && sl) emit("double_sweep", boxId, { hi, lo });
    else {
      if (sh && !st.prevSh) emit("sweep_up", boxId, { hi });
      if (sl && !st.prevSl) emit("sweep_down", boxId, { lo });
    }
    if (upper && !st.prevUpper) emit("near_top", boxId, { hi, loc: locationPct });
    if (lower && !st.prevLower) emit("near_bottom", boxId, { lo, loc: locationPct });
    if (sellAbsNew) emit("absorb_sell", boxId, { hi });
    if (buyAbsNew) emit("absorb_buy", boxId, { lo });
  }
  st.prevSh = a && sh;
  st.prevSl = a && sl;
  st.prevUpper = upper;
  st.prevLower = lower;

  // 突破后跟踪：先推进已有的，再为这根的突破开一条新的
  for (const f of st.follows) for (const fe of stepFollow(f, i, c, r)) emit(fe.type, fe.boxId, { state: fe.state, level: f.side === 1 ? f.high : f.low });
  st.follows = st.follows.filter((f) => f.state === 1 || f.state === 2);
  if (ev === 2 || ev === -2) {
    const { f, buffered } = startFollow(boxId!, ev === 2 ? 1 : -1, i, c.t, hi!, lo!, prevAtr, c.c, r.confirmBuffer);
    st.follows.push(f);
    if (buffered) emit("buffer_confirmed", boxId, { state: 1, level: ev === 2 ? hi : lo });
  }
  // 三根内回箱（Pine 的 failed）
  if (ev === 2 || ev === -2) st.fail = { brokeIx: i, waiting: true, hi, lo, boxId };
  else if (st.fail.waiting && st.fail.brokeIx !== null) {
    const failed = i - st.fail.brokeIx <= 3 && c.c >= st.fail.lo! && c.c <= st.fail.hi!;
    if (failed) emit("failed3", st.fail.boxId, { hi: st.fail.hi, lo: st.fail.lo });
    if (failed || i - st.fail.brokeIx >= 3) st.fail.waiting = false;
  }

  // LuxAlgo 原版独立基准
  const lo2 = stepLux(st.lux, { i, t: c.t, n, close: c.c, hh, ll, atrN: atrLux, window: lxWindow, recentV: lxRecentV, signed: rec.lxSigned }, r);
  const luxFrozen = st.lux.frozen;

  const follow = st.follows.length ? st.follows[st.follows.length - 1] : null;
  const snap: RangeSnap = {
    t: c.t,
    c: c.c,
    ev,
    active: a,
    boxId: a || ev === 2 || ev === -2 ? boxId : null,
    hi: a || ev === 2 || ev === -2 ? hi : null,
    lo: a || ev === 2 || ev === -2 ? lo : null,
    mid,
    age: a ? age : 0,
    locationPct,
    widthPct,
    zone,
    atr,
    er,
    comp,
    clvScore: clvScore(b, n),
    quality,
    readiness,
    coverage,
    tbCoverage,
    flow,
    tbFlow,
    recentFlow,
    tbRecentFlow,
    insideFlow,
    outsideFlow,
    outsideShare,
    topFlow,
    lowFlow,
    profileOK,
    poc: prof?.poc ?? null,
    vaLow: prof?.vaLow ?? null,
    vaHigh: prof?.vaHigh ?? null,
    bins: a && binSum > 0 ? [...A.flowBins] : null,
    binDeltas: a && binSum > 0 ? [...A.deltaBins] : null,
    conservation,
    barUsable: rec.usable,
    barReason: rec.reason,
    barDelta: rec.usable ? rec.delta : null,
    barTotal: rec.usable ? rec.total : null,
    volMatch: rec.usable && c.v > 0 ? (100 * rec.total) / c.v : null,
    valid100,
    stackBuy: rec.stackBuy,
    stackSell: rec.stackSell,
    upSamples: A.inUpperSamples.length,
    lowSamples: A.inLowerSamples.length,
    riskText,
    sh: a && sh,
    sl: a && sl,
    models,
    j0,
    j0t,
    sameLxDir,
    sameLxScore,
    lux: { active: st.lux.active, hi: st.lux.hi, lo: st.lux.lo, dir: st.lux.d === null ? null : st.lux.d >= 0 ? 1 : -1, score: st.lux.score, frozen: luxFrozen },
    follow: follow ? { boxId: follow.boxId, side: follow.side, state: follow.state, high: follow.high, low: follow.low, atr: follow.atr, buffered: follow.buffered, at: follow.atT } : null,
    riskLong: a && atr !== null ? lo! - r.stopAtr * atr : null,
    riskShort: a && atr !== null ? hi! + r.stopAtr * atr : null,
    ref: a ? null : refLevels(H, c.c, prevAtr, r),
    baseEv,
  };
  return {
    snap,
    events,
    luxClosed: lo2.closed,
    luxResolved: lo2.resolved ? { resolved: lo2.resolved, lead: lo2.lead, frozen: st.lux.frozen as 1 | -1 } : null,
  };
}

/**
 * 没有箱体时的参考位（Pine 的 refResistance / refSupport）：已确认的局部高低点（左右各 pivotN 根），取现价上方最近的
 * 和下方最近的；没有就用之前 refN 根的最高 / 最低。第二级要离第一级至少 refGap 倍 ATR。只是参考，不叫箱体。
 */
export function refLevels(H: { h: number; l: number }[], close: number, atrPrev: number | null, r: RangeRules) {
  const p = r.pivotN, L = H.length;
  const pivotAt = (end: number, kind: "h" | "l"): number | null => {
    // 以 end 为当前根，检查 end − p 是不是 2p + 1 根窗口里的极值
    if (end - 2 * p < 0) return null;
    const mid = H[end - p][kind];
    for (let k = end - 2 * p; k <= end; k++) if (kind === "h" ? H[k].h > mid : H[k].l < mid) return null;
    return mid;
  };
  let res: number | null = null, sup: number | null = null, res2: number | null = null, sup2: number | null = null;
  const pivH: number[] = [], pivL: number[] = [];
  for (let j = 1; j <= r.refN && L - 1 - j >= 0; j++) {
    const ph = pivotAt(L - 1 - j, "h");
    const pl = pivotAt(L - 1 - j, "l");
    if (ph !== null) pivH.push(ph);
    if (pl !== null) pivL.push(pl);
  }
  for (const ph of pivH) if (ph > close && (res === null || ph < res)) res = ph;
  for (const pl of pivL) if (pl < close && (sup === null || pl > sup)) sup = pl;
  const win = H.slice(Math.max(0, L - 1 - r.refN), L - 1);
  const refH = win.length ? Math.max(...win.map((x) => x.h)) : null;
  const refL = win.length ? Math.min(...win.map((x) => x.l)) : null;
  if (res === null && refH !== null && refH > close) res = refH;
  if (sup === null && refL !== null && refL < close) sup = refL;
  const gap = Math.max(1e-8, (atrPrev ?? 0) * r.refGap);
  for (const ph of pivH) if (res !== null && ph >= res + gap && (res2 === null || ph < res2)) res2 = ph;
  for (const pl of pivL) if (sup !== null && pl <= sup - gap && (sup2 === null || pl > sup2)) sup2 = pl;
  if (res2 === null && res !== null && refH !== null && refH >= res + gap) res2 = refH;
  if (sup2 === null && sup !== null && refL !== null && refL <= sup - gap) sup2 = refL;
  return { res, sup, res2, sup2 };
}

export interface ReplayResult {
  state: RangeState;
  snaps: RangeSnap[];
  events: RangeEvent[];
  luxBoxes: LuxBoxResult[];
  luxWarns: { resolved: "hit" | "wrong" | "timeout"; lead: number | null; frozen: 1 | -1 }[];
}

/** 从头逐根跑完；`keepSnaps` 只留最后多少根的快照（研究要全部时传 Infinity） */
export function replay(candles: Candle[], fpOf: (t: number) => FpBar | null = () => null, rules: RangeRules = RANGE_RULES, keepSnaps = Infinity, from?: RangeState): ReplayResult {
  const state = from ?? initState(rules);
  const snaps: RangeSnap[] = [];
  const events: RangeEvent[] = [];
  const luxBoxes: LuxBoxResult[] = [];
  const luxWarns: ReplayResult["luxWarns"] = [];
  for (let k = 0; k < candles.length; k++) {
    const res = step(state, candles[k], fpOf, rules);
    if (candles.length - k <= keepSnaps) snaps.push(res.snap);
    events.push(...res.events);
    if (res.luxClosed) luxBoxes.push(res.luxClosed);
    if (res.luxResolved) luxWarns.push(res.luxResolved);
  }
  return { state, snaps, events, luxBoxes, luxWarns };
}
