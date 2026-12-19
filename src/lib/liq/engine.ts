import type { Candle } from "../types.ts";

/**
 * 清算地图的估算引擎（纯函数，页面、命令行和以后的研究共用这一份）。
 *
 * 交易所不公布每个价位上挂着多少强平，这里和 CoinGlass 等清算热力图一样，用持仓量的变化去推：
 * - 每根 5 分钟 K 线里持仓量增加 ΔOI：每一份新合约都有一个多头和一个空头，所以新开多、新开空各 ΔOI 个币，
 *   开仓价取这根的典型价 (高 + 低 + 收) / 3；
 * - 按一组杠杆分布（`LIQ_RULES.tiers`，假设，不是交易所数据）拆开，各自算强平价：
 *   多头 = 开仓价 × (1 − 1/杠杆 + 维持保证金率)，空头 = 开仓价 × (1 + 1/杠杆 − 维持保证金率)，和 `roll.ts` 同一个公式；
 * - 之后的 K 线最低价碰到多头强平价、最高价碰到空头强平价，这一份就算“已爆”，从地图上去掉；
 * - 持仓量减少时（先扣掉这根估算爆掉的量）按比例从两边的现存仓位里减掉（平仓）；
 * - 超过 `windowSec`（页面可选 24 小时 / 7 天 / 30 天）的仓位过期。
 * 金额一律按强平价折成美元（数量 × 强平价）。只用一家交易所（Binance U 本位永续），所以绝对值比聚合多家的工具小。
 */

export interface LiqTier {
  lev: number;
  /** 占新开仓的比例，加起来为 1 */
  w: number;
}

export const LIQ_RULES = {
  /** 杠杆分布：假设，记进结果的 `rules`，以后用真实爆仓校准 */
  tiers: [
    { lev: 5, w: 0.1 },
    { lev: 10, w: 0.25 },
    { lev: 20, w: 0.25 },
    { lev: 50, w: 0.25 },
    { lev: 100, w: 0.15 },
  ] as LiqTier[],
  /** 维持保证金率，同 plan.ts 的 MMR */
  mmr: 0.005,
  /** 仓位留在地图上的时长 */
  windowSec: 7 * 86400,
  /** 热力图每隔多久记一列 */
  heatStepSec: 3600,
  /** 热力图上下留多少（相对窗口里的最高 / 最低价） */
  heatPadPct: 6,
} as const;

/** 分档宽度（美元）：BTC 100、ETH 5，其他币按价格的约 0.2% 取整 */
export function bucketOf(coin: string, price: number): number {
  if (coin === "BTC") return 100;
  if (coin === "ETH") return 5;
  const raw = price * 0.002;
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 2 ? 1 : m < 5 ? 2 : 5) * p;
}

const BAR = 300;
const LONG = 0;
const SHORT = 1;

export interface OiPoint {
  /** 采样时刻（Unix 秒，5 分钟整点） */
  t: number;
  /** 持仓量（币） */
  oi: number;
}

/** 两边的四种变化（美元），从窗口开始累计 */
export interface SideFlows {
  added: number;
  swept: number;
  closed: number;
  expired: number;
}

export interface LiqSnapshot {
  /** 这一刻（K 线收盘时刻） */
  t: number;
  total: { long: number; short: number };
  flows: { long: SideFlows; short: SideFlows };
}

export interface HeatMap {
  /** 每一列的时刻（收盘） */
  times: number[];
  /** 最低一档的价格 */
  lo: number;
  step: number;
  /** cells[列][档] = 这一档多头 + 空头强平（美元） */
  cells: number[][];
}

export interface LiqMapResult {
  coin: string;
  step: number;
  /** 最后一根算进来的 K 线的收盘时刻 */
  asOf: number;
  /** 最后一根的收盘价 */
  price: number;
  /** 档 → 美元，价格 = 档号 × step（档的下沿） */
  buckets: { p: number; long: number; short: number }[];
  total: { long: number; short: number };
  flows: { long: SideFlows; short: SideFlows };
  /** 按 `snapAt` 要的时刻记下的快照（没有到那一刻的不在里面） */
  snaps: LiqSnapshot[];
  /** 每根 K 线估算爆掉的量（美元），只记 `sweepFrom` 之后的 */
  sweeps: { t: number; long: number; short: number }[];
  /** 最近一段被扫掉的量按档（美元），从 `sweptSince` 起 */
  sweptByBucket: { p: number; long: number; short: number }[];
  heat: HeatMap | null;
  /** 有持仓量变化的 K 线根数 / 全部根数 */
  coverage: { bars: number; withOi: number; from: number | null };
  rules: { tiers: LiqTier[]; mmr: number; windowSec: number };
}

interface Cohort {
  t: number;
  side: 0 | 1;
  liq: number;
  /** 数量 = raw × 这一侧的 scale（持仓量减少时整侧按比例缩，只改 scale） */
  raw: number;
  dead: boolean;
}

/** 二叉堆：多头按强平价从高到低、空头从低到高弹出，扫单只看堆顶 */
class Heap {
  items: Cohort[] = [];
  before: (a: Cohort, b: Cohort) => boolean;
  constructor(before: (a: Cohort, b: Cohort) => boolean) {
    this.before = before;
  }
  push(c: Cohort) {
    const h = this.items;
    h.push(c);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
  }
  top(): Cohort | undefined {
    return this.items[0];
  }
  pop(): Cohort | undefined {
    const h = this.items;
    const out = h[0];
    const end = h.pop();
    if (h.length && end) {
      h[0] = end;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.before(h[l], h[m])) m = l;
        if (r < h.length && this.before(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return out;
  }
}

const emptyFlows = (): SideFlows => ({ added: 0, swept: 0, closed: 0, expired: 0 });
const copyFlows = (f: SideFlows): SideFlows => ({ ...f });

export interface LiqOptions {
  rules?: { tiers: readonly LiqTier[]; mmr: number; windowSec: number };
  /** 这些时刻（Unix 秒）各记一份快照，用第一根收盘时刻 ≥ 它的 K 线 */
  snapAt?: number[];
  /** 从这个时刻起记每根估算爆仓 */
  sweepFrom?: number;
  /** 从这个时刻起按档累计被扫掉的量 */
  sweptSince?: number;
  /** 从这个时刻起每 heatStepSec 记一列热力图；不给就不记 */
  heatFrom?: number;
  heatStepSec?: number;
  heatPadPct?: number;
}

/**
 * 按时间顺序推进 K 线（已收盘的 5 分钟）和持仓量，得到现在的强平分布。
 * 一根 K 线的持仓量变化 = 它收盘时刻的持仓量 − 开盘时刻的持仓量；两头缺一个就只算扫单、不算开平仓。
 */
export function runLiqMap(coin: string, bars: Candle[], oi: OiPoint[], opts: LiqOptions = {}): LiqMapResult {
  const rules = opts.rules ?? LIQ_RULES;
  const last = bars[bars.length - 1];
  const step = bucketOf(coin, last?.c ?? 1);
  const oiAt = new Map<number, number>();
  for (const x of oi) if (x.oi > 0) oiAt.set(Math.round(x.t / BAR) * BAR, x.oi);

  // 仓位按开仓时间排成队（过期从队头走），另按强平价各放一个堆（扫单从堆顶走）；被扫 / 过期 / 清零的标 dead
  let queue: Cohort[] = [];
  let head = 0;
  const heaps = [new Heap((a, b) => a.liq > b.liq), new Heap((a, b) => a.liq < b.liq)];
  const scale = [1, 1];
  const rawQty = [0, 0];
  const rawVal = [0, 0];
  const flows = { long: emptyFlows(), short: emptyFlows() };
  const side = (s: 0 | 1) => (s === LONG ? flows.long : flows.short);
  const valueOf = (c: Cohort) => c.raw * scale[c.side] * c.liq;
  const kill = (c: Cohort) => {
    c.dead = true;
    rawQty[c.side] -= c.raw;
    rawVal[c.side] -= c.raw * c.liq;
  };
  const snapAt = [...(opts.snapAt ?? [])].sort((a, b) => a - b);
  const snaps: LiqSnapshot[] = [];
  const sweeps: LiqMapResult["sweeps"] = [];
  const swept = new Map<number, [number, number]>();
  let withOi = 0;
  let from: number | null = null;

  // 热力图的价格范围：窗口里的最高 / 最低价外留一段
  const heatStep = opts.heatStepSec ?? LIQ_RULES.heatStepSec;
  let heat: HeatMap | null = null;
  let heatLoIdx = 0;
  let heatN = 0;
  if (opts.heatFrom != null && bars.length) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of bars)
      if (b.t >= opts.heatFrom) {
        lo = Math.min(lo, b.l);
        hi = Math.max(hi, b.h);
      }
    if (Number.isFinite(lo)) {
      const pad = (opts.heatPadPct ?? LIQ_RULES.heatPadPct) / 100;
      heatLoIdx = Math.floor((lo * (1 - pad)) / step);
      heatN = Math.floor((hi * (1 + pad)) / step) - heatLoIdx + 1;
      heat = { times: [], lo: heatLoIdx * step, step, cells: [] };
    }
  }

  const totals = () => ({ long: Math.max(0, rawVal[LONG] * scale[LONG]), short: Math.max(0, rawVal[SHORT] * scale[SHORT]) });
  const alive = function* () {
    for (let j = head; j < queue.length; j++) if (!queue[j].dead) yield queue[j];
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const close = b.t + BAR;
    // 1. 过期
    const cutoff = close - rules.windowSec;
    while (head < queue.length && queue[head].t < cutoff) {
      const c = queue[head++];
      if (c.dead) continue;
      side(c.side).expired += valueOf(c);
      kill(c);
    }
    if (head > 20_000 && head * 2 > queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
    // 2. 这根 K 线扫掉的（开仓在之前的根）：多头强平价 ≥ 最低价、空头 ≤ 最高价
    let sweptQty = 0;
    let sl = 0;
    let ss = 0;
    for (const s of [LONG, SHORT] as const) {
      const hp = heaps[s];
      for (let c = hp.top(); c && (c.dead || (s === LONG ? b.l <= c.liq : b.h >= c.liq)); c = hp.top()) {
        hp.pop();
        if (c.dead) continue;
        const v = valueOf(c);
        side(s).swept += v;
        sweptQty += c.raw * scale[s];
        if (s === LONG) sl += v;
        else ss += v;
        if (opts.sweptSince != null && close > opts.sweptSince) {
          const k = Math.floor(c.liq / step);
          const cur = swept.get(k) ?? [0, 0];
          cur[s] += v;
          swept.set(k, cur);
        }
        kill(c);
      }
    }
    if (opts.sweepFrom != null && close > opts.sweepFrom) sweeps.push({ t: b.t, long: sl, short: ss });

    // 3. 持仓量变化：爆仓单的对手可能是平仓也可能是开仓，按一半算它让持仓量变少，先加回来，免得同一份算两次
    const o0 = oiAt.get(b.t);
    const o1 = oiAt.get(close);
    if (o0 != null && o1 != null) {
      withOi++;
      from ??= b.t;
      const delta = o1 - o0 + sweptQty / 2;
      if (delta > 0) {
        const entry = (b.h + b.l + b.c) / 3;
        for (const tier of rules.tiers) {
          const q = delta * tier.w;
          if (!(q > 0)) continue;
          const lLong = entry * (1 - 1 / tier.lev + rules.mmr);
          const lShort = entry * (1 + 1 / tier.lev - rules.mmr);
          for (const [s, liq] of [
            [LONG, lLong],
            [SHORT, lShort],
          ] as const) {
            const c: Cohort = { t: b.t, side: s, liq, raw: q / scale[s], dead: false };
            queue.push(c);
            heaps[s].push(c);
            rawQty[s] += c.raw;
            rawVal[s] += c.raw * liq;
            side(s).added += q * liq;
          }
        }
      } else if (delta < 0) {
        // 每一侧按比例减 |delta| 个币（不超过这一侧现存的）
        for (const s of [LONG, SHORT] as const) {
          const qty = rawQty[s] * scale[s];
          if (!(qty > 0)) continue;
          const f = Math.max(0, 1 - -delta / qty);
          side(s).closed += rawVal[s] * scale[s] * (1 - f);
          if (f > 0) scale[s] *= f;
          else {
            for (const c of alive()) if (c.side === s) c.dead = true;
            rawQty[s] = 0;
            rawVal[s] = 0;
            scale[s] = 1;
          }
          // scale 太小时把它乘回 raw，免得新仓位的 raw 太大
          if (scale[s] < 1e-100) {
            for (const c of alive()) if (c.side === s) c.raw *= scale[s];
            rawQty[s] *= scale[s];
            rawVal[s] *= scale[s];
            scale[s] = 1;
          }
        }
      }
    }

    // 4. 快照
    while (snapAt.length && close >= snapAt[0]) {
      snapAt.shift();
      snaps.push({ t: close, total: totals(), flows: { long: copyFlows(flows.long), short: copyFlows(flows.short) } });
    }
    // 5. 热力图一列
    if (heat && opts.heatFrom != null && close > opts.heatFrom && close % heatStep === 0) {
      const col = new Array(heatN).fill(0);
      for (const c of alive()) {
        const k = Math.floor(c.liq / step) - heatLoIdx;
        if (k >= 0 && k < heatN) col[k] += valueOf(c);
      }
      heat.times.push(close);
      heat.cells.push(col.map((x) => Math.round(x)));
    }
  }

  const map = new Map<number, [number, number]>();
  for (const c of alive()) {
    const k = Math.floor(c.liq / step);
    const cur = map.get(k) ?? [0, 0];
    cur[c.side] += valueOf(c);
    map.set(k, cur);
  }
  const toRows = (m: Map<number, [number, number]>) =>
    [...m.entries()].sort((a, b) => a[0] - b[0]).map(([k, [l, s]]) => ({ p: k * step, long: l, short: s }));

  return {
    coin,
    step,
    asOf: last ? last.t + BAR : 0,
    price: last?.c ?? 0,
    buckets: toRows(map),
    total: totals(),
    flows,
    snaps,
    sweeps,
    sweptByBucket: toRows(swept),
    heat,
    coverage: { bars: bars.length, withOi, from },
    rules: { tiers: rules.tiers.map((x) => ({ ...x })), mmr: rules.mmr, windowSec: rules.windowSec },
  };
}
