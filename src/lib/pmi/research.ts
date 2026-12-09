import type { Bar, Funding, Frame, MarketState } from "./types.ts";
import { RULES } from "./rules.ts";
import { median, rollingRanks } from "./math.ts";
import { conditions } from "./state.ts";
export interface Trial {
  id: string;
  family: string;
  direction: 1 | -1;
  description: string;
  active: (f: Frame, i: number) => boolean;
}
export function trials(frames: Frame[], states: MarketState[]): Trial[] {
  const out: Trial[] = [];
  const add = (
    family: string,
    id: string,
    direction: 1 | -1,
    description: string,
    active: Trial["active"],
  ) => out.push({ family, id, direction, description, active });
  for (const v of [0.75, 0.8, 0.85]) {
    add(
      "PMI-01",
      `share-${v}`,
      -1,
      `全账户多头≥${v * 100}%`,
      (f) => (f.accounts.all.share?.long ?? -1) >= v,
    );
    add(
      "PMI-09",
      `counterexample-${v}`,
      1,
      `高多头占比下继续上涨反例 ${v}`,
      (f) => (f.accounts.all.share?.long ?? -1) >= v,
    );
  }
  add(
    "PMI-01",
    "rank95",
    -1,
    "历史95分位",
    (f) => (f.accounts.all.rank.value ?? -1) >= 0.95,
  );
  for (const h of [4, 24, 72])
    add(
      "PMI-02",
      `duration-${h}`,
      -1,
      `多头拥挤持续${h}小时`,
      (f) => f.crowdHours >= h && (f.accounts.all.rank.value ?? 0) >= 0.95,
    );
  add(
    "PMI-02",
    "crowd-falling",
    1,
    "高多头开始回落",
    (f) =>
      (f.accounts.all.share?.long ?? 0) >= 0.8 &&
      (f.accounts.all.change24 ?? 1) < 0,
  );
  for (const key of ["d1", "d2", "d"] as const) {
    for (const change of [false, true]) {
      const values = frames.map((f, i) =>
        change
          ? i >= 24 &&
            f.divergence[key] != null &&
            frames[i - 24].divergence[key] != null
            ? f.divergence[key]! - frames[i - 24].divergence[key]!
            : null
          : f.divergence[key],
      );
      const rank = rollingRanks(values, 90 * 24);
      for (const dir of [1, -1] as const)
        add(
          "PMI-03",
          `${key}-${change ? "change24" : "level"}-${dir}`,
          dir,
          `${key} ${change ? "24h变化" : "水平"}极端分歧`,
          (_, i) =>
            rank[i].value != null &&
            (dir === -1 ? rank[i].value! >= 0.95 : rank[i].value! <= 0.05),
        );
    }
  }
  for (const dir of [1, -1] as const) {
    add("PMI-04", `contrarian-${dir}`, dir, "逆势账户上升及OI积累", (f) => {
      const c = conditions(f);
      return c.rules[dir === -1 ? "S01" : "S02"] === true;
    });
    for (const crowd of [true, false])
      add(
        "PMI-05",
        `exit-${dir}-${crowd}`,
        dir,
        "仓位退出与费率回落，按拥挤分组",
        (f, i) => {
          const prev = frames[i - 24]?.funding?.f8;
          // study 1.2.0 fix: the mirror groups on the short side (long share <= 20%), and an hour without
          // an account reading belongs to neither group (1.1.0 used long >= 80% for both sides and put a
          // missing reading into the "not crowded" group)
          const long = f.accounts.all.share?.long;
          if (long == null) return false;
          const crowded = dir === 1 ? long >= 0.8 : long <= 0.2;
          return (
            f.local === (dir === 1 ? "down" : "up") &&
            conditions(f).reduce === true &&
            f.funding?.f8 != null &&
            prev != null &&
            (dir === 1 ? f.funding.f8 < prev : f.funding.f8 > prev) &&
            crowded === crowd
          );
        },
      );
    add(
      "PMI-06",
      `weak-response-${dir}`,
      dir,
      "主动流强但价格弱响应 |z4|<0.35",
      (f) =>
        f.z4 != null &&
        Math.abs(f.z4) < 0.35 &&
        (dir === 1 ? conditions(f).ps : conditions(f).pb) === true,
    );
    add(
      "PMI-06",
      `absorb-${dir}`,
      dir,
      "价格响应背离",
      (f) => conditions(f)[dir === 1 ? "sellAbsorbed" : "buyAbsorbed"] === true,
    );
    add("PMI-06", `flow-diverge-${dir}`, dir, "现货与合约主动成交背离", (f) => {
      const c = conditions(f);
      return dir === 1
        ? c.sb === true && c.ps === true
        : c.ss === true && c.pb === true;
    });
    add(
      "PMI-07",
      `trap-${dir}`,
      dir,
      "拥挤与现货支持的陷阱候选",
      (f) => conditions(f).rules[dir === 1 ? "S10" : "S09"] === true,
    );
    add(
      "PMI-10",
      `confirm-${dir}`,
      dir,
      "独立两根价格确认",
      (_, i) =>
        states[i].confirmedReversal &&
        states[i].tags.includes(dir === 1 ? "S11" : "S12"),
    );
    for (let level = 0; level < 5; level++)
      add(
        "PMI-08",
        `ablation-${dir}-${level}`,
        dir,
        `消融层级${level}:价格→仓位→OI/费率→订单流→现货`,
        (f) => {
          const c = conditions(f);
          return (
            f.local === (dir === 1 ? "up" : "down") &&
            (level < 1 || (dir === 1 ? c.short : c.long) === true) &&
            (level < 2 || (c.build === true && f.funding?.f8 != null)) &&
            (level < 3 || (dir === 1 ? c.pb : c.ps) === true) &&
            (level < 4 || (dir === 1 ? c.sb : c.ss) === true)
          );
        },
      );
  }
  for (let n = 1; n <= 12; n++) {
    const id = `S${String(n).padStart(2, "0")}` as keyof ReturnType<
      typeof conditions
    >["rules"];
    add(
      "PMI-08",
      id,
      [2, 4, 5, 7, 10, 11].includes(n) ? 1 : -1,
      `独立状态 ${id}`,
      (_, i) => states[i].tags.includes(id),
    );
  }
  return out;
}
export interface Trade {
  decision: number;
  entry: number;
  exit: number;
  gross: number;
  net: number | null;
  funding: number | null;
  mae: number;
  mfe: number;
  cost: number;
  reason?: string;
}
/** Entry strictly AFTER decision. Funding on constant base quantity / initial notional. */
export function evaluateTrade(
  bars: Map<number, Bar>,
  funding: Funding[],
  decision: number,
  horizon: number,
  dir: 1 | -1,
  cost = RULES.cost,
): Trade | null {
  const entry = (Math.floor(decision / 3600) + 1) * 3600,
    exit = entry + horizon * 3600,
    first = bars.get(entry),
    last = bars.get(exit);
  if (
    !first ||
    !last ||
    first.source !== "binance-futures" ||
    last.source !== "binance-futures"
  )
    return null;
  const held: Bar[] = [];
  for (let t = entry; t < exit; t += 3600) {
    const b = bars.get(t);
    if (!b || b.source !== "binance-futures") return null;
    held.push(b);
  }
  const settlements = funding.filter((f) => f.t > entry && f.t <= exit); // must prove coverage across entry/exit using adjacent settlements
  const before = funding.filter((f) => f.t <= entry).at(-1),
    after = funding.find((f) => f.t > exit);
  const span = [
    ...(before ? [before] : []),
    ...settlements,
    ...(after ? [after] : []),
  ];
  const complete =
    !!before &&
    !!after &&
    span.every(
      (f, i) =>
        i === 0 ||
        (f.intervalHours != null &&
          Math.abs(f.t - span[i - 1].t - f.intervalHours * 3600) <= 2),
    );
  let payment = 0;
  for (const f of settlements) {
    const markProxy = bars.get(Math.floor(f.t / 3600) * 3600)?.o;
    if (markProxy == null) return null;
    payment += (dir * f.rate * markProxy) / first.o;
  }
  const gross = dir * (last.o / first.o - 1),
    returns = held.flatMap((b) => [
      dir * (b.h / first.o - 1),
      dir * (b.l / first.o - 1),
    ]);
  return {
    decision,
    entry,
    exit,
    gross,
    net: complete ? gross - cost - payment : null,
    funding: complete ? payment : null,
    mae: Math.min(0, ...returns),
    mfe: Math.max(0, ...returns),
    cost,
    ...(!complete ? { reason: "funding coverage/interval unknown" } : {}),
  };
}
export function firstTouch(
  b: Bar,
  entry: number,
  stop: number,
  target: number,
  dir: 1 | -1,
) {
  const sl = dir === 1 ? b.l <= stop : b.h >= stop,
    tp = dir === 1 ? b.h >= target : b.l <= target;
  return sl && tp
    ? { result: "ambiguous", conservative: dir * (stop / entry - 1) }
    : sl
      ? { result: "stop", conservative: dir * (stop / entry - 1) }
      : tp
        ? { result: "target", conservative: dir * (target / entry - 1) }
        : { result: "none", conservative: null };
}
export function bhAdjust(p: (number | null)[]) {
  const rows = p
      .flatMap((v, i) => (v == null ? [] : [{ v, i }]))
      .sort((a, b) => a.v - b.v),
    out: (number | null)[] = p.map(() => null);
  let q = 1;
  for (let k = rows.length - 1; k >= 0; k--) {
    q = Math.min(q, (rows[k].v * rows.length) / (k + 1));
    out[rows[k].i] = q;
  }
  return out;
}
const mean = (x: number[]) =>
  x.length ? x.reduce((s, v) => s + v, 0) / x.length : null;
function rng(seed = 20261203) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };
}
export function interval(values: number[], rounds = 1000) {
  if (values.length < 10) return null;
  const random = rng();
  const means = Array.from({ length: rounds }, () => {
    let s = 0;
    for (let i = 0; i < values.length; i++)
      s += values[Math.floor(random() * values.length)];
    return s / values.length;
  }).sort((a, b) => a - b);
  return [means[Math.floor(rounds * 0.025)], means[Math.floor(rounds * 0.975)]];
}
export function summarize(trades: Trade[]) {
  const net = trades.flatMap((t) => (t.net == null ? [] : [t.net]));
  return {
    n: trades.length,
    netN: net.length,
    mean: mean(net),
    median: median(net),
    positiveFraction: net.length
      ? net.filter((x) => x > 0).length / net.length
      : null,
    ci95: interval(net),
    grossMean: mean(trades.map((t) => t.gross)),
    fundingMean: mean(
      trades.flatMap((t) => (t.funding == null ? [] : [t.funding])),
    ),
    maeMean: mean(trades.map((t) => t.mae)),
    mfeMean: mean(trades.map((t) => t.mfe)),
  };
}
export function selectEvents(
  frames: Frame[],
  active: Trial["active"],
  horizon: number,
) {
  let absent = 4,
    lastExit = -Infinity;
  const events: number[] = [];
  frames.forEach((f, i) => {
    const yes = active(f, i);
    if (yes) {
      if (absent >= 4 && f.asOf > lastExit) {
        events.push(i);
        lastExit = (Math.floor(f.asOf / 3600) + 1 + horizon) * 3600;
      }
      absent = 0;
    } else absent++;
  });
  return events;
}
/**
 * Data end of pmi-study-1.1.0: the public archive reached 2026-12-03. pmi-study-1.0.1 ended at
 * 2026-12-03T00:00:00Z. Extending the data does not change any threshold and is not forward validation.
 */
export const STUDY_END = Date.parse("2026-12-04T00:00:00Z") / 1000;
export function splitAt(t: number) {
  const train = Date.parse("2024-12-02T00:00:00Z") / 1000,
    val = Date.parse("2025-12-02T00:00:00Z") / 1000,
    end = STUDY_END,
    embargo = 168 * 3600;
  if (
    Math.abs(t - train) <= embargo ||
    Math.abs(t - val) <= embargo ||
    t >= end
  )
    return "purged";
  return t < train ? "train" : t < val ? "validation" : "retrospective";
}
/**
 * Resample whole clusters (calendar months) instead of single events. Events inside one month are not
 * independent, so an event-level interval is too narrow; this one can only make the gate harder to pass.
 */
export function clusterInterval(
  values: number[],
  clusters: number[],
  rounds = 1000,
) {
  if (values.length < 10) return null;
  const groups = new Map<number, number[]>();
  values.forEach((v, i) => {
    const g = groups.get(clusters[i]);
    if (g) g.push(v);
    else groups.set(clusters[i], [v]);
  });
  const keys = [...groups.keys()];
  if (keys.length < 4) return null;
  const random = rng();
  const means = Array.from({ length: rounds }, () => {
    let s = 0,
      n = 0;
    for (let k = 0; k < keys.length; k++) {
      for (const v of groups.get(keys[Math.floor(random() * keys.length)])!) {
        s += v;
        n++;
      }
    }
    return s / n;
  }).sort((a, b) => a - b);
  return [means[Math.floor(rounds * 0.025)], means[Math.floor(rounds * 0.975)]];
}

/**
 * Signal-minus-control differences: event-level and cluster-level 95% intervals and a two-sided sign-flip p.
 * Shared by the return comparison and the 1.2.0 risk endpoints, so every paired number uses one test.
 */
export function pairedTest(diff: number[], clusters?: number[]) {
  const ci = interval(diff);
  const clusterCi = clusters ? clusterInterval(diff, clusters) : null;
  let p: number | null = null;
  if (diff.length >= 10) {
    const random = rng();
    let extreme = 0;
    const observed = Math.abs(mean(diff)!);
    for (let k = 0; k < 1999; k++) {
      let sum = 0;
      for (const v of diff) sum += (random() < 0.5 ? -1 : 1) * v;
      if (Math.abs(sum / diff.length) >= observed) extreme++;
    }
    p = (extreme + 1) / 2000;
  }
  return {
    n: diff.length,
    edge: mean(diff),
    ci95: ci,
    clusterCi95: clusterCi,
    p,
  };
}

/** Paired within-time-stratum controls. Pair spans are non-overlapping, no reuse. */
export function comparePairs(
  pairs: { signal: Trade; control: Trade; cluster?: number }[],
) {
  const kept = pairs.filter(
    (p) => p.signal.net != null && p.control.net != null,
  );
  return pairedTest(
    kept.map((p) => p.signal.net! - p.control.net!),
    kept.every((p) => p.cluster != null) ? kept.map((p) => p.cluster!) : undefined,
  );
}

/**
 * The ten pre-registered primary hypotheses: one variant per family, at the 24h horizon. Each was picked
 * from the specification's own default wording (for example "V1 默认主规则仅 rank>=0.95"), not from any
 * result. Every other variant, horizon and split is exploratory.
 */
export const PRIMARY: Record<string, string> = {
  "PMI-01": "rank95",
  "PMI-02": "duration-24",
  "PMI-03": "d-level-1",
  "PMI-04": "contrarian--1",
  "PMI-05": "exit--1-true",
  "PMI-06": "absorb-1",
  "PMI-07": "trap-1",
  "PMI-08": "ablation-1-4",
  "PMI-09": "counterexample-0.8",
  "PMI-10": "confirm-1",
};
export const PRIMARY_HORIZON = 24;
