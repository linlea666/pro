import type { Dir } from "./series.ts";

/**
 * 首次冻结预警（Pine V3.3 的 j* 变量）：每箱最多一次；冻结后不改方向、不重发；方向变了或风险触发只“取消观察”，
 * 原预测照样结算。结算先于当前根：冻结后第 1–forecastN 根内收盘越界 = 同向 / 反向（第 forecastN 根越界仍算），
 * 到期没越界 = 超时；数据到头还没结算 = 删失（由研究按 outcome 1 处理）。
 */
export type Outcome = 0 | 1 | 2 | 3 | 4; // 0 无，1 待定，2 限时同向，3 限时反向，4 超时

export interface WarnSt {
  dir: Dir;
  run: number;
  frozen: 0 | 1 | -1;
  at: number | null;
  atT: number | null;
  price: number | null;
  score: number | null;
  outcome: Outcome;
  invalid: boolean;
  /** 冻结时同箱修正原版的方向（配对比较用） */
  lxAt: Dir;
}

export const newWarn = (): WarnSt => ({ dir: null, run: 0, frozen: 0, at: null, atT: null, price: null, score: null, outcome: 0, invalid: false, lxAt: null });

export interface WarnInput {
  i: number;
  t: number;
  ev: 0 | 1 | 2 | -2;
  active: boolean;
  raw: Dir;
  score: number | null;
  blocked: boolean;
  close: number;
  lxDir: Dir;
}

export interface WarnOut {
  issued: 0 | 1 | -1;
  cancel: boolean;
  resolved: Outcome;
  lead: number | null;
}

export function stepWarn(w: WarnSt, x: WarnInput, r: { persistN: number; forecastN: number; jointCut: number }): WarnOut {
  const out: WarnOut = { issued: 0, cancel: false, resolved: 0, lead: null };
  if (x.ev === 1) Object.assign(w, newWarn());
  if (w.outcome === 1 && w.at !== null && x.i > w.at) {
    if ((x.ev === 2 || x.ev === -2) && x.i - w.at <= r.forecastN) {
      w.outcome = x.ev === 2 * w.frozen ? 2 : 3;
      out.resolved = w.outcome;
      out.lead = x.i - w.at;
    } else if (x.i - w.at >= r.forecastN) {
      w.outcome = 4;
      out.resolved = 4;
    }
  }
  if (x.active) {
    const isDir = x.raw === 1 || x.raw === -1;
    w.run = isDir ? (x.raw === w.dir ? w.run + 1 : 1) : 0;
    w.dir = x.raw;
    if (w.outcome === 1 && !w.invalid && (x.raw !== w.frozen || x.blocked)) {
      w.invalid = true;
      out.cancel = true;
    }
    if (w.frozen === 0 && isDir && w.run >= r.persistN && !x.blocked && x.score !== null && x.score >= r.jointCut) {
      w.frozen = x.raw as 1 | -1;
      w.at = x.i;
      w.atT = x.t;
      w.price = x.close;
      w.score = x.score;
      w.outcome = 1;
      w.lxAt = x.lxDir;
      out.issued = w.frozen;
    }
  } else {
    w.dir = null;
    w.run = 0;
  }
  return out;
}
