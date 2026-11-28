import type { Detector } from "./rules.ts";

/**
 * 箱体引擎（Pine V3.3 `f_engine`）：过去 n 根完整 K 线的高低差 ≤ ATR × 敏感度，就在这根收盘锁定上下沿。
 * 收盘严格高于上沿 / 低于下沿才结束（等于边界不算）；新窗口不得与上一箱体的结束 K 线重叠。
 * R1 加 ER ≤ 上限，R2 加短长 ATR 比 ≤ 上限，R3 加 ER 和上下沿各自的独立触达组数（连续触达算一组）。
 */
export interface BoxSt {
  active: boolean;
  top: number | null;
  bot: number | null;
  /** 形成窗口起点、成箱那根的 bar 序号 */
  start: number | null;
  formedAt: number | null;
  /** 成箱那根的开盘时刻 = box_id */
  id: number | null;
  lastEnd: number | null;
  age: number;
  /** CLV 记量（旧蓄势、模型 A） */
  delta: number;
  total: number;
  good: boolean;
}

export const newBox = (): BoxSt => ({ active: false, top: null, bot: null, start: null, formedAt: null, id: null, lastEnd: null, age: 0, delta: 0, total: 0, good: false });

export interface BoxInput {
  i: number;
  t: number;
  n: number;
  close: number;
  high: number;
  low: number;
  hh: number | null;
  ll: number | null;
  atr: number | null;
  er: number | null;
  compression: number | null;
  vol: number;
  signedVol: number;
  sumV: number | null;
  sumD: number | null;
  missing: number;
  /** 最近 n 根的高、低（从旧到新），R3 数触达用 */
  highs: number[];
  lows: number[];
}

export interface BoxRules {
  sens: number;
  erMax: number;
  compressMax: number;
  touchMin: number;
  edge: number;
}

/** 0 无事件，1 成箱，2 / −2 收盘上破 / 下破；sh / sl 上扫 / 下扫（影线越界、收盘在内） */
export function stepBox(b: BoxSt, x: BoxInput, engine: Detector, r: BoxRules): { event: 0 | 1 | 2 | -2; sh: boolean; sl: boolean } {
  let event: 0 | 1 | 2 | -2 = 0;
  let sh = false, sl = false;
  const gate =
    engine === "R0" ||
    ((engine === "R1" || engine === "R3") && x.er !== null && x.er <= r.erMax) ||
    (engine === "R2" && x.compression !== null && x.compression <= r.compressMax);
  if (b.active) {
    if (x.close > b.top! || x.close < b.bot!) {
      event = x.close > b.top! ? 2 : -2;
      b.active = false;
      b.lastEnd = x.i;
    } else {
      sh = x.high > b.top!;
      sl = x.low < b.bot!;
      b.age += 1;
      b.total += x.vol;
      b.delta += x.signedVol;
    }
  } else if (
    x.i >= x.n - 1 && x.atr !== null && x.hh !== null && x.ll !== null && x.sumV !== null && x.sumD !== null &&
    x.hh > x.ll && x.hh - x.ll <= x.atr * r.sens && gate && (b.lastEnd === null || x.i - x.n + 1 > b.lastEnd)
  ) {
    let ok = true;
    if (engine === "R3") {
      const band = ((x.hh - x.ll) * r.edge) / 100;
      let hitsH = 0, hitsL = 0, prevH = false, prevL = false;
      for (let k = 0; k < x.highs.length; k++) {
        const hitH = x.highs[k] >= x.hh - band;
        const hitL = x.lows[k] <= x.ll + band;
        if (hitH && !prevH) hitsH++;
        if (hitL && !prevL) hitsL++;
        prevH = hitH;
        prevL = hitL;
      }
      ok = hitsH >= r.touchMin && hitsL >= r.touchMin;
    }
    if (ok) {
      b.active = true;
      b.top = x.hh;
      b.bot = x.ll;
      b.start = x.i - x.n + 1;
      b.formedAt = x.i;
      b.id = x.t;
      b.age = x.n;
      b.total = x.sumV;
      b.delta = x.sumD;
      b.good = x.missing === 0;
      event = 1;
    }
  }
  return { event, sh, sl };
}

/** 旧 CLV 蓄势 = 50 × 成熟度 + 50 × 成交量差强度（20% 占比满分）。不是概率 */
export function clvScore(b: BoxSt, n: number): number | null {
  if (!b.active) return 0;
  if (!b.good || !(b.total > 0)) return null;
  return 50 * Math.min(b.age / (2 * n), 1) + 50 * Math.min(Math.abs(b.delta) / b.total / 0.2, 1);
}
