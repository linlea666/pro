import type { Candle } from "../types.ts";
import { barShape } from "../ta/barshape.ts";

export interface ScenarioQuote {
  price: number;
  source: string;
  asOf: number;
  stored: boolean;
  hour: { start: number; open: number; high: number; low: number; shapes: string[] } | null;
}

export function bearishEngulf(previous: Candle | undefined, current: Candle) {
  return !!previous && previous.t + 3600 === current.t && previous.c > previous.o &&
    current.c < current.o && current.o >= previous.c && current.c <= previous.o;
}

/** Build the forming hour only from contiguous five-minute candles from one venue. */
export function quoteFromBars(bars: Candle[], source: string, fetchedMs: number, stored: boolean): ScenarioQuote | null {
  const last = bars.at(-1);
  if (!last) return null;
  const fetched = Math.floor(fetchedMs / 1000);
  const asOf = Math.min(fetched, last.t + (stored ? 0 : 300));
  const quote: ScenarioQuote = { price: last.c, source, asOf, stored, hour: null };
  if (stored || last.t !== Math.floor(fetched / 300) * 300) return quote;
  const start = Math.floor(last.t / 3600) * 3600;
  const count = (last.t - start) / 300 + 1;
  const collect = (group: Candle[], from: number, size: number): Candle | undefined => {
    if (group.length !== size || !group.every((b, i) => b.t === from + 300 * i)) return;
    return { t: from, o: group[0].o, c: group[size - 1].c, h: Math.max(...group.map(b => b.h)),
      l: Math.min(...group.map(b => b.l)), v: group.reduce((n, b) => n + b.v, 0) };
  };
  const current = collect(bars.slice(-count), start, count);
  if (!current) return quote;
  const previous = collect(bars.slice(-count - 12, -count), start - 3600, 12);
  const shapes: string[] = [];
  if (barShape([current], 0)?.longWick === "upper") shapes.push("长上影");
  if (bearishEngulf(previous, current)) shapes.push("看跌吞没");
  quote.hour = { start, open: current.o, high: current.h, low: current.l, shapes };
  return quote;
}
