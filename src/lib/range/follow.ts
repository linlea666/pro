/**
 * 突破后跟踪（Pine V3.3 的 follow*）：以原边界和突破前一根的 ATR 为冻结参考。
 * 收回旧箱体或越过反向边界 = 失效；followN 根内影线回到旧边界 retestAtr 倍 ATR 内、收盘仍在外侧 = 回踩候选；
 * 收盘离旧边界 ≥ confirmBuffer 倍 ATR = 幅度确认；followN 根结束 = 观察期结束（不保证延续）。
 * 每个箱体一条独立生命周期（按 box_id），新箱体或新突破不覆盖没结束的跟踪。
 */
export type FollowState = 1 | 2 | 3 | 4 | 5; // 1 观察，2 回踩已确认，3 回箱失效，4 观察期结束，5 反向越过旧箱失效

export interface FollowSt {
  boxId: number;
  side: 1 | -1;
  at: number;
  atT: number;
  high: number;
  low: number;
  atr: number | null;
  close: number;
  state: FollowState;
  buffered: boolean;
}

export interface FollowEvent {
  boxId: number;
  type: "retest" | "follow_invalid" | "follow_end" | "buffer_confirmed";
  state: FollowState;
}

export function startFollow(boxId: number, side: 1 | -1, i: number, t: number, hi: number, lo: number, prevAtr: number | null, close: number, confirmBuffer: number): { f: FollowSt; buffered: boolean } {
  const buffered = prevAtr !== null && prevAtr > 0 && (side === 1 ? close - hi : lo - close) >= confirmBuffer * prevAtr;
  return { f: { boxId, side, at: i, atT: t, high: hi, low: lo, atr: prevAtr, close, state: 1, buffered }, buffered };
}

export function stepFollow(f: FollowSt, i: number, bar: { h: number; l: number; c: number }, r: { followN: number; retestAtr: number; confirmBuffer: number }): FollowEvent[] {
  const ev: FollowEvent[] = [];
  if (f.state !== 1 && f.state !== 2) return ev;
  const elapsed = i - f.at;
  const returned = bar.c >= f.low && bar.c <= f.high;
  const opposite = f.side === 1 ? bar.c < f.low : bar.c > f.high;
  if (opposite || returned) {
    f.state = opposite ? 5 : 3;
    ev.push({ boxId: f.boxId, type: "follow_invalid", state: f.state });
  } else if (elapsed <= r.followN) {
    const level = f.side === 1 ? f.high : f.low;
    const a = f.atr;
    const touch = a !== null && (f.side === 1 ? bar.l <= level + r.retestAtr * a && bar.c > level : bar.h >= level - r.retestAtr * a && bar.c < level);
    if (touch && f.state === 1) {
      f.state = 2;
      ev.push({ boxId: f.boxId, type: "retest", state: 2 });
    }
    if (!f.buffered && a !== null && (f.side === 1 ? bar.c - level : level - bar.c) >= r.confirmBuffer * a) {
      f.buffered = true;
      ev.push({ boxId: f.boxId, type: "buffer_confirmed", state: f.state });
    }
    if (elapsed >= r.followN) {
      f.state = 4;
      ev.push({ boxId: f.boxId, type: "follow_end", state: 4 });
    }
  } else {
    f.state = 4;
    ev.push({ boxId: f.boxId, type: "follow_end", state: 4 });
  }
  return ev;
}
