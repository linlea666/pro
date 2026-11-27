import type { Candle } from "../types.ts";
import { ema, macd } from "../ta/core.ts";
import { relVolume } from "../ta/plan.ts";
import { atrSeries } from "../ta/risk.ts";
import { swings } from "../ta/structure.ts";
import { aggregate, HOUR, START, TOL } from "./btc.ts";

const DAY = 24 * HOUR;

/** Truncate at the last gap: an EMA spanning missing bars is not a three-day EMA. */
function continuous(bars: Candle[], seconds: number) {
  for (let i = bars.length - 1; i > 0; i--) {
    if (bars[i].t !== bars[i - 1].t + seconds) return bars.slice(i);
  }
  return bars;
}

export function evidence(daily: Candle[], end: number, hourlyLow: number | null = null, supportFrom = START) {
  const closed = continuous(daily.filter(b => b.t + DAY <= end), DAY);
  const three = aggregate(closed, DAY, 3);
  const weeks = aggregate(closed, DAY, 7, 4 * DAY);
  const closes = three.map(b => b.c);
  const fast = ema(closes, 10), slow = ema(closes, 20);
  const i = three.length - 1;
  const support = hourlyLow ?? 55_000;
  let tests = 0, testing = false, flattened = false, breakout = false;
  for (let n = 20; n <= i; n++) {
    const b = three[n];
    if (b.t < supportFrom) continue;
    if (b.c < support * (1 - TOL)) { tests = 0; testing = false; flattened = false; breakout = false; continue; }
    const touches = b.l <= support * (1 + TOL);
    if (touches && !testing) tests++;
    testing = touches;
    const slope = slow[n] / slow[n - 1] - 1;
    if (tests >= 2 && Math.abs(slope) <= 0.005) flattened = true;
    if (flattened && b.c > b.o && b.c > Math.max(fast[n], slow[n]) &&
        three[n - 1].c <= Math.max(fast[n - 1], slow[n - 1]) && relVolume(three, n) >= 1.5) breakout = true;
    if (b.c < Math.min(fast[n], slow[n])) breakout = false;
  }
  const threeDay = i >= 20 ? {
    end: three[i].t + 3 * DAY, fast: fast[i], slow: slow[i], tests, support, flattened, breakout,
    rising: fast[i] > fast[i - 1] && slow[i] > slow[i - 1], volume: relVolume(three, i),
    slope: (slow[i] / slow[i - 1] - 1) * 100,
  } : null;
  const { line, signal } = macd(weeks.map(b => b.c));
  const j = weeks.length - 1;
  if (!Number.isFinite(signal[j])) return { threeDay, week: null };
  const lows = swings(weeks, atrSeries(weeks)).filter(p => p.kind === "low" && Number.isFinite(line[p.i]));
  const [a, b] = lows.slice(-2);
  const divergence = !!(a && b && b.price < a.price && line[b.i] > line[a.i]);
  // Count distinct visits from below, starting at the previous swing low.
  let visits = 0, near = false;
  if (a) for (let k = a.i; k <= j; k++) {
    const inside = line[k] >= -0.005 * weeks[k].c;
    if (!near && inside && k > a.i) visits++;
    near = inside;
  }
  return { threeDay, week: {
    end: weeks[j].t + 7 * DAY, dif: line[j], dea: signal[j], visits, divergence,
    lows: lows.slice(-2).map(p => ({ t: p.t, price: p.price, dif: line[p.i], known: weeks[p.confirmedAt].t + 7 * DAY })),
    above: line[j] > 0, holding: line[j] > 0 && line[j - 1] > 0, rising: line[j] > line[j - 1],
  } };
}
