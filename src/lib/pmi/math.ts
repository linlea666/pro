import type { Rank, Share, Bar, Flow, Observation, Funding } from "./types.ts";
import { RULES } from "./rules.ts";
export const emptyRank = (): Rank => ({
  value: null,
  n: 0,
  spanHours: 0,
  coverage: 0,
  median: null,
});
export function shares(
  r: number | null,
  long?: number | null,
  short?: number | null,
): Share | null {
  if (long != null || short != null) {
    if (
      long == null ||
      short == null ||
      ![long, short].every(Number.isFinite) ||
      long < 0 ||
      short < 0 ||
      long > 1 ||
      short > 1 ||
      Math.abs(long + short - 1) > 0.0003
    )
      return null;
    const ratio = short === 0 || long === 0 ? null : long / short;
    if (
      r != null &&
      ratio != null &&
      (!Number.isFinite(r) ||
        r <= 0 ||
        Math.abs(r - ratio) > Math.max(0.002, ratio * 0.002))
    )
      return null;
    return { long, short, ratio };
  }
  return r != null && Number.isFinite(r) && r > 0
    ? { long: r / (1 + r), short: 1 / (1 + r), ratio: r }
    : null;
}
export const pp = (a: number, b: number) => (a - b) * 100;

/**
 * One rule for "when could this have been known". Archive rows carry an estimated publication delay,
 * REST rows carry the actual receipt time. Every reader must use these three, never its own formula.
 */
export const metricAvailableAt = (o: Observation, delay: number = RULES.delay) =>
  o.availability === "estimated" ? o.t + delay : o.availableAt;
export const barAvailableAt = (b: Bar, delay: number = RULES.delay) =>
  b.availability === "estimated" ? b.t + RULES.hour + delay : b.availableAt;
export const fundingAvailableAt = (f: Funding, delay: number = RULES.delay) =>
  f.availability === "estimated" ? f.t + delay : f.availableAt;

export function fundingCost(
  rate: number,
  interval: number | null,
  notional = 10000,
) {
  return {
    f8: interval && interval > 0 ? (rate * 8) / interval : null,
    cost: notional * rate,
    daily: interval && interval > 0 ? (notional * rate * 24) / interval : null,
  };
}
/** Same settled cost expressed as a share of the margin behind the position (display only). */
export function marginCost(
  rate: number,
  interval: number | null,
  leverage: number,
  notional = 10000,
) {
  const c = fundingCost(rate, interval, notional);
  return c.daily == null || !(leverage > 0) ? null : c.daily / (notional / leverage);
}
/** Deterministic selection avoids sorting 720 values twice for every replay hour. */
export function median(values: number[]) {
  if (!values.length) return null;
  const a = [...values];
  const select = (k: number) => {
    let left = 0,
      right = a.length - 1;
    while (left < right) {
      const pivot = a[(left + right) >>> 1];
      let i = left,
        j = right;
      while (i <= j) {
        while (a[i] < pivot) i++;
        while (a[j] > pivot) j--;
        if (i <= j) {
          [a[i], a[j]] = [a[j], a[i]];
          i++;
          j--;
        }
      }
      if (k <= j) right = j;
      else if (k >= i) left = i;
      else break;
    }
    return a[k];
  };
  const k = Math.floor(a.length / 2),
    high = select(k);
  return a.length % 2 ? high : (select(k - 1) + high) / 2;
}
export function mad(values: number[]) {
  const m = median(values);
  return m == null
    ? null
    : median(values.map((v) => Math.abs(v - m)))! * 1.4826;
}
export function lower(a: number[], x: number) {
  let l = 0,
    h = a.length;
  while (l < h) {
    const m = (l + h) >>> 1;
    if (a[m] < x) l = m + 1;
    else h = m;
  }
  return l;
}
export function upper(a: number[], x: number) {
  let l = 0,
    h = a.length;
  while (l < h) {
    const m = (l + h) >>> 1;
    if (a[m] <= x) l = m + 1;
    else h = m;
  }
  return l;
}
/** Hourly equally-spaced input; null is a gap. Current observation never enters its own reference. */
export function rollingRanks(
  values: (number | null)[],
  hours: number,
  minHours = hours,
  coverage = 0.8,
): Rank[] {
  const sorted: number[] = [];
  const out: Rank[] = [];
  for (let i = 0; i < values.length; i++) {
    if (i > 0 && values[i - 1] != null)
      sorted.splice(lower(sorted, values[i - 1]!), 0, values[i - 1]!);
    if (i > hours && values[i - hours - 1] != null)
      sorted.splice(lower(sorted, values[i - hours - 1]!), 1);
    const span = Math.min(i, hours),
      n = sorted.length,
      v = values[i];
    const usable = span >= minHours && n >= span * coverage;
    out.push({
      value:
        v != null && usable ? (lower(sorted, v) + upper(sorted, v)) / (2 * n) : null,
      n,
      spanHours: span,
      coverage: span ? n / span : 0,
      median: usable
        ? n % 2
          ? sorted[n >> 1]
          : (sorted[(n >> 1) - 1] + sorted[n >> 1]) / 2
        : null,
    });
  }
  return out;
}
export function flow(bars: Bar[], hours: number, end: number): Flow | null {
  if (
    bars.length !== hours ||
    bars.some(
      (b, i) =>
        b.t !== end - (hours - i) * 3600 ||
        b.tbv == null ||
        !Number.isFinite(b.tbv) ||
        b.tbv < 0 ||
        b.tbv > b.v ||
        !Number.isFinite(b.v) ||
        b.v < 0 ||
        b.source !== bars[0].source,
    )
  )
    return null;
  const v = bars.reduce((s, b) => s + b.v, 0),
    buy = bars.reduce((s, b) => s + b.tbv!, 0);
  return v > 0
    ? {
        buyShare: buy / v,
        delta: 2 * buy - v,
        imbalance: (2 * buy - v) / v,
        volume: v,
      }
    : null;
}
export function oiChange(
  current: Observation | null,
  anchor: Observation | null,
  target: number,
  tolerance = 3600,
) {
  return current &&
    anchor &&
    current.source === anchor.source &&
    current.symbol === anchor.symbol &&
    current.metric === "oi" &&
    anchor.metric === "oi" &&
    anchor.t <= target &&
    target - anchor.t <= tolerance &&
    current.value > 0 &&
    anchor.value > 0
    ? current.value / anchor.value - 1
    : null;
}
export function premium(cb: number, bn: number, usdt: number) {
  return [cb, bn, usdt].every((x) => Number.isFinite(x) && x > 0)
    ? cb / (bn * usdt) - 1
    : null;
}
