/**
 * 足迹（真实逐笔主动成交，按价格分档）。数据层存 5 分钟一根、每档 `FP_BUCKET` USDT；这里把它拼成任意周期的一根，
 * 再按 Pine V3.3 的 `f_distribute` 分摊到箱体的固定分桶。
 *
 * 一档 [lo, hi) 半开；买 = 主动买入（aggTrade 的 m 为假），卖 = 主动卖出。
 */

export interface FpRow {
  lo: number;
  hi: number;
  buy: number;
  sell: number;
}

export type FpStatus = "valid" | "partial" | "missing";

export interface FpBar {
  /** 这一根的开盘时刻（unix 秒） */
  t: number;
  rows: FpRow[];
  buy: number;
  sell: number;
  status: FpStatus;
  /** partial / missing 的原因 */
  reason?: string;
}

/** 一个 5 分钟分档（数据层的存储单位） */
export interface FpCell {
  t: number;
  bucket: number;
  buy: number;
  sell: number;
}

/**
 * 把 [t, t + sec) 里的 5 分钟分档拼成一根。`parts` 是这段时间里每根 5 分钟的状态（按开盘时刻）；
 * 少一根或有一根不是 valid，整根就是 partial（没有任何数据为 missing）。
 */
export function buildBar(t: number, sec: number, width: number, cells: FpCell[], parts: Map<number, FpStatus>): FpBar {
  const expect = sec / 300;
  let ok = 0, bad = 0;
  for (let s = t; s < t + sec; s += 300) {
    const st = parts.get(s);
    if (st === "valid") ok++;
    else if (st) bad++;
  }
  const agg = new Map<number, FpRow>();
  let buy = 0, sell = 0;
  for (const c of cells) {
    if (c.t < t || c.t >= t + sec) continue;
    let r = agg.get(c.bucket);
    if (!r) agg.set(c.bucket, (r = { lo: c.bucket * width, hi: (c.bucket + 1) * width, buy: 0, sell: 0 }));
    r.buy += c.buy;
    r.sell += c.sell;
    buy += c.buy;
    sell += c.sell;
  }
  const rows = [...agg.values()].sort((a, b) => a.lo - b.lo);
  if (ok === 0 && bad === 0) return { t, rows: [], buy: 0, sell: 0, status: "missing", reason: "没有逐笔数据" };
  if (ok < expect) return { t, rows, buy, sell, status: "partial", reason: `5 分钟足迹 ${ok}/${expect} 根有效` };
  return { t, rows, buy, sell, status: "valid" };
}

export interface FpQuality {
  usable: boolean;
  /** 0 可用，1 缺数，2 超行数预算，3 内部校验失败（同 Pine 的 reason） */
  reason: 0 | 1 | 2 | 3;
  stackBuy: number;
  stackSell: number;
}

/** Pine 的逐根质量检查 + 堆叠失衡（对角比较，`imbalanceX` 倍，零分母时要求分子够量） */
export function checkBar(fp: FpBar | null, rowBudget: number, imbalanceX: number): FpQuality {
  const none: FpQuality = { usable: false, reason: 1, stackBuy: 0, stackSell: 0 };
  if (!fp || fp.status !== "valid") return none;
  const total = fp.buy + fp.sell;
  const levels = fp.rows.length;
  if (!(total > 0) || levels === 0) return none;
  if (levels > rowBudget) return { ...none, reason: 2 };
  const tol = Math.max(1e-6, total * 1e-6);
  let sb = 0, ss = 0;
  for (let j = 0; j < levels; j++) {
    const r = fp.rows[j];
    if (!(r.buy >= 0 && r.sell >= 0 && r.hi > r.lo)) return { ...none, reason: 3 };
    if (j > 0 && r.lo < fp.rows[j - 1].hi - 1e-9) return { ...none, reason: 3 };
    sb += r.buy;
    ss += r.sell;
  }
  if (Math.abs(sb - fp.buy) > tol || Math.abs(ss - fp.sell) > tol) return { ...none, reason: 3 };
  // 对角：本档主动买 vs 下一档主动卖；本档主动卖 vs 上一档主动买。只比相邻（中间空档就断开）。
  const enough = (r: FpRow) => r.buy + r.sell >= (total / levels) * 0.5;
  const adjBelow = (j: number) => j > 0 && Math.abs(fp.rows[j].lo - fp.rows[j - 1].hi) < 1e-9;
  const minQty = (total / levels) * 0.5;
  const beats = (num: number, den: number) => (den > 0 ? num >= imbalanceX * den : num >= minQty && num > 0);
  let upRun = 0, downRun = 0, stackBuy = 0, stackSell = 0;
  for (let j = 0; j < levels; j++) {
    const r = fp.rows[j];
    if (!adjBelow(j)) upRun = downRun = 0;
    const buyImb = adjBelow(j) && beats(r.buy, fp.rows[j - 1].sell);
    const sellImb = j + 1 < levels && adjBelow(j + 1) && beats(r.sell, fp.rows[j + 1].buy);
    upRun = enough(r) && buyImb ? upRun + 1 : 0;
    downRun = enough(r) && sellImb ? downRun + 1 : 0;
    stackBuy = Math.max(stackBuy, upRun);
    stackSell = Math.max(stackSell, downRun);
  }
  return { usable: true, reason: 0, stackBuy, stackSell };
}

export interface Distributed {
  external: number;
  externalDelta: number;
  upperLocal: number;
  upperDelta: number;
  lowerLocal: number;
  lowerDelta: number;
  innerTop: number;
  innerTopD: number;
  innerLow: number;
  innerLowD: number;
}

/** Pine `f_distribute`：区内量按行与分桶的重叠长度分摊，区外、上下沿局部单独记账。`amounts` / `deltas` 原地累加 */
export function distribute(fp: FpBar, lowBound: number, highBound: number, edgePct: number, amounts: number[], deltas: number[]): Distributed {
  const count = amounts.length;
  const width = highBound - lowBound;
  const step = width / count;
  const edgeW = (width * edgePct) / 100;
  const d: Distributed = { external: 0, externalDelta: 0, upperLocal: 0, upperDelta: 0, lowerLocal: 0, lowerDelta: 0, innerTop: 0, innerTopD: 0, innerLow: 0, innerLowD: 0 };
  for (const r of fp.rows) {
    const l = r.lo, h = r.hi, q = r.buy + r.sell, dx = r.buy - r.sell, span = h - l;
    const inside = Math.max(0, Math.min(h, highBound) - Math.max(l, lowBound)) / span;
    d.external += q * (1 - inside);
    d.externalDelta += dx * (1 - inside);
    const topFrac = Math.max(0, h - Math.max(l, highBound - edgeW)) / span;
    const lowFrac = Math.max(0, Math.min(h, lowBound + edgeW) - l) / span;
    d.upperLocal += q * topFrac;
    d.upperDelta += dx * topFrac;
    d.lowerLocal += q * lowFrac;
    d.lowerDelta += dx * lowFrac;
    const it = Math.max(0, Math.min(h, highBound) - Math.max(l, highBound - edgeW)) / span;
    const il = Math.max(0, Math.min(h, lowBound + edgeW) - Math.max(l, lowBound)) / span;
    d.innerTop += q * it;
    d.innerTopD += dx * it;
    d.innerLow += q * il;
    d.innerLowD += dx * il;
    if (inside > 0) {
      const j0 = Math.max(0, Math.floor((l - lowBound) / step));
      const j1 = Math.min(count - 1, Math.floor((h - lowBound) / step));
      for (let j = j0; j <= j1; j++) {
        const frac = Math.max(0, Math.min(h, lowBound + (j + 1) * step) - Math.max(l, lowBound + j * step)) / span;
        amounts[j] += q * frac;
        deltas[j] += dx * frac;
      }
    }
  }
  return d;
}

export interface Profile {
  poc: number;
  vaLow: number;
  vaHigh: number;
  pocIndex: number;
}

/** POC = 量最大的桶的中点，并列取离中轴最近的（再并列取低侧）；价值区从 POC 往量大的一侧扩，并列取低侧 */
export function profileOf(bins: number[], lo: number, hi: number, vaPct: number): Profile | null {
  const rows = bins.length;
  const sum = bins.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return null;
  const maximum = Math.max(...bins);
  let p = 0, closest = rows + 1;
  for (let j = 0; j < rows; j++) {
    const dist = Math.abs(j + 0.5 - rows / 2);
    if (bins[j] === maximum && dist < closest) {
      p = j;
      closest = dist;
    }
  }
  let left = p, right = p, covered = bins[p];
  const target = (sum * vaPct) / 100;
  while (covered < target && (left > 0 || right < rows - 1)) {
    const lv = left > 0 ? bins[left - 1] : -1;
    const rv = right < rows - 1 ? bins[right + 1] : -1;
    if (lv >= rv) {
      left--;
      covered += lv;
    } else {
      right++;
      covered += rv;
    }
  }
  const step = (hi - lo) / rows;
  return { poc: lo + (p + 0.5) * step, vaLow: lo + left * step, vaHigh: lo + (right + 1) * step, pocIndex: p };
}
