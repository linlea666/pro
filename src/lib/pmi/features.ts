import type {
  RawInput,
  Frame,
  Observation,
  Bar,
  Account,
  Metric,
  Funding,
} from "./types.ts";
import { RULES } from "./rules.ts";
import {
  shares,
  pp,
  mad,
  flow,
  rollingRanks,
  emptyRank,
  oiChange,
  fundingCost,
  lower,
  upper,
  metricAvailableAt,
  barAvailableAt,
  fundingAvailableAt,
} from "./math.ts";
import { background, local } from "./regime.ts";
const H = 3600;
/** Build causal hourly snapshots once. No I/O, imports of prior business judgments or future pivots. */
export function computeFrames(
  input: RawInput,
  from: number,
  to: number,
  delay: number = RULES.delay,
  rankDays: number = RULES.rankDays,
): Frame[] {
  const first = Math.floor(from / H) * H,
    last = Math.floor((to - delay) / H) * H;
  const series = new Map<Metric, Observation[]>();
  for (const metric of [
    "allRatio",
    "topAccountRatio",
    "topPositionRatio",
    "oi",
    "oiUsd",
    "takerRatio",
  ] as Metric[]) {
    series.set(
      metric,
      input.metrics
        .filter(
          (r) =>
            r.source === "binance-futures" &&
            r.symbol === "BTCUSDT" &&
            r.metric === metric &&
            r.quality === "valid" &&
            r.period === 900 &&
            Number.isFinite(r.value) &&
            r.value > 0,
        )
        .sort((a, b) => a.t - b.t || a.availableAt - b.availableAt),
    );
  }
  function observation(
    metric: Metric,
    t: number,
    asOf: number,
    maxAge: number,
    ageAt = t,
  ) {
    const rows = series.get(metric)!;
    let lo = 0,
      hi = rows.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (rows[m].t <= t) lo = m + 1;
      else hi = m;
    }
    for (let i = lo - 1; i >= 0 && ageAt - rows[i].t <= maxAge; i--) {
      const r = rows[i],
        available = metricAvailableAt(r, delay);
      if (available <= asOf) return { ...r, availableAt: available };
    }
    return null;
  }
  const bars = (rows: Bar[], source: Bar["source"]) =>
    new Map(
      rows
        .filter(
          (b) =>
            b.source === source &&
            [b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) &&
            b.c > 0 &&
            b.l > 0 &&
            b.h >= Math.max(b.o, b.c) &&
            b.l <= Math.min(b.o, b.c),
        )
        .map((b) => [b.t, b]),
    );
  const p = bars(input.perp, "binance-futures"),
    s = bars(input.spot, "binance-spot");
  const get = (m: Map<number, Bar>, t: number, asOf: number) => {
    const b = m.get(t);
    return b && barAvailableAt(b, delay) <= asOf ? b : null;
  };
  const window = (m: Map<number, Bar>, end: number, h: number, asOf: number) =>
    Array.from({ length: h }, (_, i) => get(m, end - (h - i) * H, asOf)).filter(
      (b): b is Bar => b != null,
    );
  const settlements = input.funding
    .filter((f) => Number.isFinite(f.rate))
    .sort((a, b) => a.t - b.t);
  const frames: Frame[] = [];
  const obs: {
    all: Observation | null;
    topAccount: Observation | null;
    topPosition: Observation | null;
  }[] = [];
  for (let t = first; t <= last; t += H) {
    const asOf = t + delay;
    const close = get(p, t - H, asOf),
      missing: Frame["missing"] = [];
    const ret = (h: number) => {
      const anchor = get(p, t - (h + 1) * H, asOf);
      return close && anchor ? Math.log(close.c / anchor.c) : null;
    };
    const returns: number[] = [];
    for (let k = 1; k <= 720; k++) {
      const a = get(p, t - (k + 1) * H, asOf),
        b = get(p, t - (k + 2) * H, asOf);
      if (a && b) returns.push(Math.log(a.c / b.c));
    }
    const sigma = returns.length >= 720 * 0.9 ? mad(returns) : null;
    const z = (h: number) => {
      const r = ret(h);
      return r != null && sigma && sigma > 0
        ? r / (sigma * Math.sqrt(h))
        : null;
    };
    const z4 = z(4),
      z24 = z(24),
      z168 = z(168);
    const account = (metric: Metric): [Account, Observation | null] => {
      const r = observation(metric, t, asOf, RULES.ratioAge, asOf),
        share = r ? shares(r.value, r.long, r.short) : null;
      const delta = (h: number) => {
        const b = observation(metric, t - h * H, asOf, RULES.ratioAge),
          sh = b ? shares(b.value, b.long, b.short) : null;
        return share && sh ? pp(share.long, sh.long) : null;
      };
      if (!share)
        missing.push({
          feature: metric,
          reason: observation(metric, t, asOf, Infinity) ? "stale" : "missing",
        });
      return [
        {
          share,
          change24: delta(24),
          change168: delta(168),
          rank: emptyRank(),
          at: r?.t ?? null,
          availableAt: r?.availableAt ?? null,
          origin: r?.origin ?? null,
        },
        r,
      ];
    };
    const [all, ar] = account("allRatio"),
      [topAccount, tr] = account("topAccountRatio"),
      [topPosition, pr] = account("topPositionRatio");
    const same = ar && tr && pr && ar.t === tr.t && ar.t === pr.t;
    const log = (a: Account, b: Account) =>
      same && a.share?.ratio && b.share?.ratio
        ? Math.log(a.share.ratio) - Math.log(b.share.ratio)
        : null;
    const d1 = log(all, topAccount),
      d2 = log(topAccount, topPosition);
    const oi = observation("oi", t, asOf, RULES.oiAge, asOf),
      old = (h: number) =>
        observation("oi", t - h * H, asOf, RULES.anchorTolerance);
    const perpFlow = flow(window(p, t, 4, asOf), 4, t),
      spotFlow = flow(window(s, t, 4, asOf), 4, t);
    let funding: Frame["funding"] = null;
    for (let i = settlements.length - 1; i >= 0; i--) {
      const f = settlements[i],
        avail = fundingAvailableAt(f, delay);
      if (f.t <= t && avail <= asOf) {
        if (t - f.t <= Math.max(8, f.intervalHours ?? 8) * H) {
          const past = settlements
            .slice(Math.max(0, i - 2160), i)
            .filter(
              (x) =>
                x.t >= f.t - 90 * 86400 &&
                x.intervalHours &&
                x.availableAt <= asOf,
            );
          const vals = past
            .map((x) => (x.rate * 8) / x.intervalHours!)
            .sort((a, b) => a - b);
          const c = fundingCost(f.rate, f.intervalHours);
          const span = past.length ? (f.t - past[0].t) / H : 0;
          const expected =
            past.reduce((a, x) => a + (x.intervalHours ?? 0), 0) / 2160;
          funding = {
            ...f,
            availableAt: avail,
            ...c,
            rank: {
              value:
                vals.length >= 90 &&
                span >= 89 * 24 &&
                expected >= 0.8 &&
                c.f8 != null
                  ? (lower(vals, c.f8) + upper(vals, c.f8)) / (2 * vals.length)
                  : null,
              n: vals.length,
              spanHours: span,
              coverage: expected,
              median: vals.length
                ? vals.length % 2
                  ? vals[vals.length >> 1]
                  : (vals[(vals.length >> 1) - 1] + vals[vals.length >> 1]) / 2
                : null,
            },
          };
        }
        break;
      }
    }
    const prev7 = window(p, t - H, 168, asOf),
      prev24 = window(p, t - 2 * H, 24, asOf),
      prev = get(p, t - 2 * H, asOf);
    const low =
        prev7.length === 168 ? Math.min(...prev7.map((b) => b.l)) : null,
      high = prev7.length === 168 ? Math.max(...prev7.map((b) => b.h)) : null;
    const high24 =
        prev24.length === 24 ? Math.max(...prev24.map((b) => b.h)) : null,
      low24 = prev24.length === 24 ? Math.min(...prev24.map((b) => b.l)) : null;
    const chg24 = oiChange(oi, old(24), t - 24 * H);
    const quadrant: Frame["quadrant"] =
      z24 != null && chg24 != null && z24 !== 0 && chg24 !== 0
        ? z24 > 0
          ? chg24 > 0
            ? "priceUpOiUp"
            : "priceUpOiDown"
          : chg24 > 0
            ? "priceDownOiUp"
            : "priceDownOiDown"
        : null;
    if (!close) missing.push({ feature: "price", reason: "missing" });
    if (!sigma)
      missing.push({ feature: "volatility", reason: "insufficientHistory" });
    if (!oi) missing.push({ feature: "oi", reason: "stale" });
    if (!perpFlow) missing.push({ feature: "perpFlow", reason: "missing" });
    if (!spotFlow) missing.push({ feature: "spotFlow", reason: "missing" });
    frames.push({
      asOf,
      confirmedAt: close ? t : null,
      price: close?.c ?? null,
      background: background(z24, z168),
      local: local(z4),
      sigma,
      z4,
      z24,
      z168,
      accounts: { all, topAccount, topPosition },
      divergence: {
        d1,
        d2,
        d: d1 != null && d2 != null ? d1 + d2 : null,
        pp:
          same && all.share && topPosition.share
            ? pp(all.share.long, topPosition.share.long)
            : null,
      },
      oi: {
        value: oi?.value ?? null,
        before24: old(24)?.value ?? null,
        change4: oiChange(oi, old(4), t - 4 * H),
        change24: chg24,
        change168: oiChange(oi, old(168), t - 168 * H),
        rank: emptyRank(),
        at: oi?.t ?? null,
        origin: oi?.origin ?? null,
      },
      perpFlow,
      spotFlow,
      perpRank: emptyRank(),
      spotRank: emptyRank(),
      funding,
      sweepLow: close && low != null ? close.l < low && close.c >= low : null,
      sweepHigh:
        close && high != null ? close.h > high && close.c <= high : null,
      sweepLowLevel:
        close && low != null && close.l < low && close.c >= low
          ? close.l
          : null,
      sweepHighLevel:
        close && high != null && close.h > high && close.c <= high
          ? close.h
          : null,
      breakUp:
        close && prev && high24 != null
          ? close.c > high24 && prev.c > high24
          : null,
      breakDown:
        close && prev && low24 != null
          ? close.c < low24 && prev.c < low24
          : null,
      recentDown: false,
      recentUp: false,
      crowdHours: 0,
      quadrant,
      missing,
    });
    obs.push({ all: ar, topAccount: tr, topPosition: pr });
  }
  for (const key of ["all", "topAccount", "topPosition"] as const) {
    const ranks = rollingRanks(
      frames.map((f) => f.accounts[key].share?.long ?? null),
      rankDays * 24,
      RULES.minRankDays * 24,
    );
    frames.forEach((f, i) => (f.accounts[key].rank = ranks[i]));
  }
  const ranks = (fn: (f: Frame) => number | null) =>
    rollingRanks(frames.map(fn), 90 * 24);
  const oiRanks = ranks((f) => f.oi.change24),
    perpRanks = ranks((f) => f.perpFlow?.imbalance ?? null),
    spotRanks = ranks((f) => f.spotFlow?.imbalance ?? null);
  frames.forEach((f, i) => {
    f.oi.rank = oiRanks[i];
    f.perpRank = perpRanks[i];
    f.spotRank = spotRanks[i];
    f.recentDown = frames
      .slice(Math.max(0, i - 24), i + 1)
      .some((x) => x.background === "down");
    f.recentUp = frames
      .slice(Math.max(0, i - 24), i + 1)
      .some((x) => x.background === "up");
    const rank = f.accounts.all.rank.value;
    const prev = frames[i - 1]?.accounts.all.rank.value;
    f.crowdHours =
      rank != null && (rank >= 0.95 || rank <= 0.05)
        ? (prev != null &&
          ((rank >= 0.95 && prev >= 0.95) || (rank <= 0.05 && prev <= 0.05))
            ? frames[i - 1].crowdHours
            : 0) + 1
        : 0;
    for (const [feature, r] of [
      ["accountRank", f.accounts.all.rank],
      ["oiRank", f.oi.rank],
      ["perpRank", f.perpRank],
      ["spotRank", f.spotRank],
    ] as const)
      if (r.value == null)
        f.missing.push({ feature, reason: "insufficientHistory" });
  });
  return frames;
}
