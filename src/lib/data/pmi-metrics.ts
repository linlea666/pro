import type { Metric, Observation, Bar, Funding } from "../pmi/types.ts";
import { RULES } from "../pmi/rules.ts";
export const METRIC_FIELDS: Record<string, Metric> = {
  sum_open_interest: "oi",
  sum_open_interest_value: "oiUsd",
  count_toptrader_long_short_ratio: "topAccountRatio",
  sum_toptrader_long_short_ratio: "topPositionRatio",
  count_long_short_ratio: "allRatio",
  sum_taker_long_short_vol_ratio: "takerRatio",
};
export const finite = (s: unknown): number | null =>
  s == null || String(s).trim() === "" || !Number.isFinite(Number(s))
    ? null
    : Number(s);
export function seconds(n: number) {
  return Math.floor(n / (n > 1e14 ? 1e6 : n > 1e11 ? 1000 : 1));
}
/** Header mapped. Missing fields are not zero. Preserve actual sample time. */
export function parsePerpMetrics(
  csv: string,
  rawRef: string,
  delay = RULES.delay,
) {
  const lines = csv
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);
  const header = lines
    .shift()!
    .split(",")
    .map((s) => s.trim());
  if (!header.includes("create_time") || !header.includes("symbol"))
    throw new Error("metrics header missing create_time/symbol");
  const rows: Observation[] = [];
  const rejected: Record<string, number> = {};
  const add = (k: string) => (rejected[k] = (rejected[k] ?? 0) + 1);
  for (const line of lines) {
    const cells = line.split(",");
    const field = (k: string) => cells[header.indexOf(k)];
    const t =
      Date.parse(field("create_time")?.replace(" ", "T").replace(/Z?$/, "Z")) /
      1000;
    if (field("symbol") !== "BTCUSDT" || !Number.isInteger(t)) {
      add("symbol/time");
      continue;
    }
    for (const [key, metric] of Object.entries(METRIC_FIELDS)) {
      const value = finite(field(key));
      if (value == null || value <= 0) {
        add(metric);
        continue;
      }
      rows.push({
        source: "binance-futures",
        symbol: "BTCUSDT",
        metric,
        period: 300,
        t,
        availableAt: t + delay,
        value,
        origin: "archive",
        availability: "estimated",
        quality: "valid",
        rawRef,
      });
    }
  }
  return { header, rows, rejected };
}
export function parsePmiBars(
  csv: string,
  source: Bar["source"],
  rawRef: string,
  delay = RULES.delay,
): Bar[] {
  const out: Bar[] = [];
  for (const line of csv.trim().split(/\r?\n/)) {
    const f = line.split(",");
    if (f[0] === "open_time") continue;
    const n = f.map(finite);
    if (n[0] == null) continue;
    const [t, o, h, l, c, v] = [seconds(n[0]), ...n.slice(1, 6)] as number[];
    const tbv = n[9];
    if (
      ![t, o, h, l, c, v].every(Number.isFinite) ||
      t % 3600 ||
      o <= 0 ||
      l <= 0 ||
      h < Math.max(o, c, l) ||
      l > Math.min(o, c) ||
      v < 0 ||
      tbv == null ||
      tbv < 0 ||
      tbv > v
    )
      continue;
    out.push({
      source,
      t,
      o,
      h,
      l,
      c,
      v,
      tbv,
      availableAt: t + 3600 + delay,
      availability: "estimated",
      rawRef,
    });
  }
  return out;
}
export function parsePmiFunding(
  csv: string,
  rawRef: string,
  delay = RULES.delay,
): Funding[] {
  const lines = csv.trim().split(/\r?\n/);
  const head = lines.shift()!.split(",");
  if (
    !["calc_time", "funding_interval_hours", "last_funding_rate"].every((k) =>
      head.includes(k),
    )
  )
    throw new Error("funding header mismatch");
  return lines.flatMap((l) => {
    const f = l.split(",");
    const n = (k: string) => finite(f[head.indexOf(k)]);
    const t = n("calc_time"),
      rate = n("last_funding_rate"),
      intervalHours = n("funding_interval_hours");
    return t == null || rate == null
      ? []
      : [
          {
            t: seconds(t),
            rate,
            intervalHours:
              intervalHours && intervalHours > 0 && intervalHours <= 24
                ? intervalHours
                : null,
            availableAt: seconds(t) + delay,
            availability: "estimated" as const,
            rawRef,
          },
        ];
  });
}
