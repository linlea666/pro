/**
 * 逐根递推的小工具。状态都是普通对象，可以直接 JSON 序列化进 checkpoint。
 */

/** Pine `ta.rma`：前 len 个值取 SMA 作种子，之后 (prev × (len − 1) + x) ÷ len */
export interface Rma {
  len: number;
  count: number;
  sum: number;
  val: number | null;
}

export const newRma = (len: number): Rma => ({ len, count: 0, sum: 0, val: null });

export function pushRma(r: Rma, x: number): number | null {
  if (r.val === null) {
    r.count++;
    r.sum += x;
    if (r.count >= r.len) r.val = r.sum / r.len;
  } else r.val = (r.val * (r.len - 1) + x) / r.len;
  return r.val;
}

/** Pine `ta.tr(true)`：第一根（没有前收盘）= 高 − 低 */
export function trueRange(h: number, l: number, prevClose: number | null): number {
  if (prevClose === null) return h - l;
  return Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Pine `f_direction`：null = 缺数，0 = 有效但中性 */
export type Dir = 1 | -1 | 0 | null;
export function direction(x: number | null, threshold: number): Dir {
  if (x === null || !Number.isFinite(x)) return null;
  return x > threshold ? 1 : x < -threshold ? -1 : 0;
}
