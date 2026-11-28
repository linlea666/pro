import type { Dir } from "./series.ts";

/**
 * LuxAlgo 原版独立数值基准（Pine V3.3 的 lx*），只用收盘采样：严格小于 ATR × K、ATR 长度 = n、
 * 形成窗口可以和上一箱重叠；成箱那根重复记量（窗口 n 根 + 成箱根再记一次），突破那根也入账。
 * 阳线（含十字星）记正量、阴线记负量；Ready = min(100, 50 × 箱龄 ÷ n + 50 × |累计带符号量| ÷ 最近 n 根量)。
 * 三种口径分开：最终云颜色（含突破根，事后图形复现）、破前一根（诊断）、首次达到 originalCut 分的冻结方向（限时预测）。
 */
export interface LuxSt {
  active: boolean;
  hi: number | null;
  lo: number | null;
  age: number;
  d: number | null;
  prior: Dir;
  frozen: 0 | 1 | -1;
  at: number | null;
  pending: boolean;
  score: number | null;
  id: number | null;
}

export const newLux = (): LuxSt => ({ active: false, hi: null, lo: null, age: 0, d: null, prior: null, frozen: 0, at: null, pending: false, score: null, id: null });

export interface LuxBoxResult {
  id: number;
  actual: 1 | -1;
  finalDir: Dir;
  priorDir: Dir;
}

export interface LuxOut {
  formed: boolean;
  issued: 0 | 1 | -1;
  /** 冻结预警的结算：hit / wrong / timeout */
  resolved: "hit" | "wrong" | "timeout" | null;
  lead: number | null;
  closed: LuxBoxResult | null;
}

export function stepLux(s: LuxSt, x: { i: number; t: number; n: number; close: number; hh: number | null; ll: number | null; atrN: number | null; window: number; recentV: number; signed: number }, r: { sens: number; forecastN: number; originalCut: number }): LuxOut {
  const out: LuxOut = { formed: false, issued: 0, resolved: null, lead: null, closed: null };
  if (!s.active && x.i >= x.n - 1 && x.hh !== null && x.ll !== null && x.atrN !== null && x.hh - x.ll < x.atrN * r.sens) {
    Object.assign(s, newLux(), { active: true, hi: x.hh, lo: x.ll, age: x.n - 1, d: x.window, id: x.t });
    out.formed = true;
  }
  if (s.active) {
    s.age += 1;
    s.d = (s.d ?? 0) + x.signed;
    const exit = x.close > s.hi! || x.close < s.lo!;
    const actual: 1 | -1 = x.close > s.hi! ? 1 : -1;
    const dir: Dir = s.d >= 0 ? 1 : -1;
    s.score = x.recentV > 0 ? Math.min(100, (50 * s.age) / x.n + (50 * Math.abs(s.d)) / x.recentV) : null;
    if (s.pending && s.at !== null && x.i > s.at && (exit || x.i - s.at >= r.forecastN)) {
      if (exit && x.i - s.at <= r.forecastN) {
        out.resolved = actual === s.frozen ? "hit" : "wrong";
        out.lead = x.i - s.at;
      } else out.resolved = "timeout";
      s.pending = false;
    }
    if (exit) {
      out.closed = { id: s.id!, actual, finalDir: dir, priorDir: s.prior };
      s.active = false;
    } else {
      if (s.frozen === 0 && s.score !== null && s.score >= r.originalCut) {
        s.frozen = dir as 1 | -1;
        s.at = x.i;
        s.pending = true;
        out.issued = s.frozen;
      }
      s.prior = dir;
    }
  }
  return out;
}
