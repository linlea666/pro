import { getKlines, closedThrough, readStored, SOURCE_LABEL } from "../data/klines.ts";
import { evaluateBtc, HOUR, START } from "./btc.ts";
import { evidence } from "./context.ts";

async function hourlyHistory(asOf: number) {
  const raw = await getKlines("BTC", "1h");
  const source = raw.source === "local" ? raw.stored! : raw.source;
  const end = Math.min(asOf, closedThrough(raw));
  // Warm up the 4h swings using the same pre-publication window on every replay.
  const from = START - 30 * 24 * HOUR;
  const count = Math.max(2000, Math.ceil((raw.fetchedAt / 1000 - from) / HOUR) + 1);
  const stored = readStored("BTC", "1h", source, Math.min(730 * 24, count));
  const history = new Map(stored.map(b => [b.t, b]));
  for (const b of raw.candles) history.set(b.t, b);
  const bars = Array.from(history.values()).filter(b => b.t >= from && b.t + HOUR <= end).sort((a, b) => a.t - b.t);
  if (!bars.length || bars[0].t !== from) throw new Error("小时历史尚未覆盖预案起点和结构预热期，等待数据补齐。");
  const gap = bars.findIndex((b, i) => i > 0 && b.t !== bars[i - 1].t + HOUR);
  if (gap > 0 && bars[gap - 1].t + HOUR < START) throw new Error("预案开始前的小时历史有缺口。");
  return { bars: gap < 0 ? bars : bars.slice(0, gap), end, source, label: SOURCE_LABEL[source], gap: gap >= 0, stored: raw.source === "local" };
}

async function dailyHistory() {
  const raw = await getKlines("BTC", "1d", 900);
  const source = raw.source === "local" ? raw.stored! : raw.source;
  const past = readStored("BTC", "1d", source, 2400);
  const history = new Map(past.map(b => [b.t, b]));
  for (const b of raw.candles) history.set(b.t, b);
  const bars = [...history.values()].filter(b => b.t >= START - 730 * 24 * HOUR && b.t + 24 * HOUR <= closedThrough(raw)).sort((a, b) => a.t - b.t);
  return { bars, label: SOURCE_LABEL[source] };
}

export async function hourlyScenario(asOf = Infinity) {
  const [hourly, daily] = await Promise.all([hourlyHistory(asOf), dailyHistory().catch(() => null)]);
  let cacheKey = "";
  let context: ReturnType<typeof evidence> | null = null;
  function contextAt(end: number, low: number | null, knownAt: number) {
    const day = Math.floor(end / (24 * HOUR));
    const key = [day, low, knownAt].join(":");
    if (key !== cacheKey) {
      cacheKey = key;
      context = daily ? evidence(daily.bars, end, low, knownAt) : null;
    }
    return context;
  }
  const result = evaluateBtc(hourly.bars, hourly.end, (end, low, knownAt) => {
    const ctx = contextAt(end, low, knownAt);
    const t = ctx?.threeDay, w = ctx?.week;
    return !!(t?.breakout && t.rising && w && w.visits >= 2 && w.holding && w.rising &&
      end - t.end < 72 * HOUR && end - w.end < 168 * HOUR);
  });
  const end = result.last ? result.last.t + HOUR : 0;
  const ctx = contextAt(end, result.anchorLow, result.lowConfirmedAt ?? START);
  return { ...result, label: hourly.label, gap: hourly.gap, stored: hourly.stored, context: ctx && { ...ctx, label: daily!.label } };
}
