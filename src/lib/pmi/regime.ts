import type { Background } from "./types.ts";
import { RULES } from "./rules.ts";
export function background(
  z24: number | null,
  z168: number | null,
): Background {
  return z24 == null || z168 == null
    ? "unknown"
    : z24 >= RULES.bgZ && z168 > 0
      ? "up"
      : z24 <= -RULES.bgZ && z168 < 0
        ? "down"
        : Math.abs(z24) < 1 && Math.abs(z168) < 1
          ? "range"
          : "mixed";
}
export function local(z4: number | null) {
  return z4 == null
    ? ("unknown" as const)
    : z4 >= RULES.localZ
      ? ("up" as const)
      : z4 <= -RULES.localZ
        ? ("down" as const)
        : ("flat" as const);
}

/** Independent 4H/day price background from complete source-specific aggregates. */
export function aggregateBackground(
  bars: import("./types.ts").Bar[],
  asOf: number,
  periodHours: 4 | 24,
) {
  const step = periodHours * 3600,
    group = new Map<number, import("./types.ts").Bar[]>();
  for (const b of bars) {
    if (
      b.source !== "binance-futures" ||
      b.availableAt > asOf ||
      b.t + 3600 > asOf
    )
      continue;
    const t = Math.floor(b.t / step) * step;
    const list = group.get(t) ?? [];
    list.push(b);
    group.set(t, list);
  }
  const valid = new Map<number, number>();
  for (const [t, list] of group) {
    list.sort((a, b) => a.t - b.t);
    if (
      list.length === periodHours &&
      list.every((b, i) => b.t === t + i * 3600)
    )
      valid.set(t, list.at(-1)!.c);
  }
  const end = Math.floor((asOf - 900) / step) * step,
    price = valid.get(end - step);
  const logs: number[] = [];
  for (let k = 1; k <= 720 / periodHours; k++) {
    const a = valid.get(end - (k + 1) * step),
      b = valid.get(end - (k + 2) * step);
    if (a && b) logs.push(Math.log(a / b));
  }
  const med = (x: number[]) => {
    const sorted = [...x].sort((a, b) => a - b),
      m = Math.floor(sorted.length / 2);
    return sorted.length
      ? sorted.length % 2
        ? sorted[m]
        : (sorted[m - 1] + sorted[m]) / 2
      : null;
  };
  const m = med(logs),
    sigma =
      m != null && logs.length >= (720 / periodHours) * 0.9
        ? 1.4826 * med(logs.map((r) => Math.abs(r - m)))!
        : null;
  const z = (hours: number) => {
    const anchor = valid.get(end - step - hours * 3600);
    return price && anchor && sigma && sigma > 0
      ? Math.log(price / anchor) / (sigma * Math.sqrt(hours / periodHours))
      : null;
  };
  const z24 = z(24),
    z168 = z(168);
  return {
    periodHours,
    confirmedAt: price ? end : null,
    background: background(z24, z168),
    z24,
    z168,
    sigma,
    n: logs.length,
  };
}
