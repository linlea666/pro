import type { Frame, Rank } from "./types.ts";
import type { Trial } from "./research.ts";
import { RULES, V2_VERSION } from "./rules.ts";
import { pp, rollingRanks } from "./math.ts";

/**
 * PMI V2 (pmi-study-1.2.0 registration, sections B and F). Every threshold that can change a research number
 * or a description lives here, under one version; none was chosen from a case or a result. Research and the
 * page share this file. The twelve states stay as event recognisers; this adds independent dimensions.
 */
export const V2 = Object.freeze({
  version: V2_VERSION,
  // B: the "80% longs" idea, split into six hypotheses
  longShare: 0.8,
  longRank: 0.95,
  persistHours: 72,
  changeRank: 0.95,
  // F1 RAI: accounts adding against the background, with open interest growing
  raiPP: 3,
  // F2 LFR: a flush of open interest, then a rebuild
  flushRank: 0.1,
  flushLookback: 72,
  rebuildRank: 0.7,
  // F3 PRI: price response against order flow
  priDays: 90,
  priCoverage: 0.8,
  priBuyRank: 0.8,
  priSellRank: 0.2,
  priResidual: 1.5,
  // descriptions of the six dimensions (no research number depends on these)
  tiltRank: 0.8,
  flowRank: 0.8,
  fundingRank: 0.8,
  responseResidual: 1,
  /** A dimension that stopped holding is shown as "exit" for this many hours. */
  exitHours: RULES.eventExitHours,
  /** "ease": still holding, but its magnitude is lower than this many hours ago. */
  easeHours: 4,
});

const H = 3600;

/** Per-hour inputs of the V2 families. Causal: hour i only reads hours <= i. */
export interface V2Point {
  /** Long account share change, percentage points, over 24 / 168 / 720 hours. */
  chg24: number | null;
  chg168: number | null;
  chg720: number | null;
  /** Rank of each change among its own past changes (365 days, at least 90). */
  rank24: Rank;
  rank168: Rank;
  rank720: Rank;
  /** Consecutive hours with a long share of at least V2.longShare. */
  longHours: number;
  /** Hours since open interest last flushed (24h change rank <= V2.flushRank), null when not within the look-back. */
  sinceFlush: number | null;
  /** Standardised residual of z4 against perpetual order flow, regressed on the past 90 days. */
  residual: number | null;
}

/** The PRI regression: z4 = a + b * imbalance on strictly earlier hours, residual in units of its own spread. */
function residuals(frames: Frame[]) {
  const w = V2.priDays * 24;
  const out: (number | null)[] = [];
  let n = 0,
    sx = 0,
    sy = 0,
    sxx = 0,
    sxy = 0,
    syy = 0;
  const pair = (f: Frame) =>
    f.perpFlow && f.z4 != null ? ([f.perpFlow.imbalance, f.z4] as const) : null;
  const add = (p: readonly [number, number], k: 1 | -1) => {
    n += k;
    sx += k * p[0];
    sy += k * p[1];
    sxx += k * p[0] * p[0];
    sxy += k * p[0] * p[1];
    syy += k * p[1] * p[1];
  };
  for (let i = 0; i < frames.length; i++) {
    if (i > 0) {
      const p = pair(frames[i - 1]);
      if (p) add(p, 1);
    }
    if (i > w) {
      const p = pair(frames[i - w - 1]);
      if (p) add(p, -1);
    }
    const now = pair(frames[i]);
    const vx = sxx / n - (sx / n) ** 2;
    if (!now || n < w * V2.priCoverage || !(vx > 0)) {
      out.push(null);
      continue;
    }
    const b = (sxy / n - (sx / n) * (sy / n)) / vx,
      a = sy / n - b * (sx / n);
    const mse =
      (syy - 2 * a * sy - 2 * b * sxy + n * a * a + 2 * a * b * sx + b * b * sxx) / n;
    out.push(mse > 0 ? (now[1] - (a + b * now[0])) / Math.sqrt(mse) : null);
  }
  return out;
}

export function v2Timeline(frames: Frame[]): V2Point[] {
  const long = frames.map((f) => f.accounts.all.share?.long ?? null);
  // hours are consecutive in a frame list; a change is only taken when both ends are exactly h hours apart
  const change = (h: number) =>
    frames.map((f, i) =>
      i >= h && long[i] != null && long[i - h] != null && f.asOf - frames[i - h].asOf === h * H
        ? pp(long[i]!, long[i - h]!)
        : null,
    );
  const c24 = change(24),
    c168 = change(168),
    c720 = change(720);
  const ranks = (v: (number | null)[]) =>
    rollingRanks(v, RULES.rankDays * 24, RULES.minRankDays * 24);
  const r24 = ranks(c24),
    r168 = ranks(c168),
    r720 = ranks(c720);
  const res = residuals(frames);
  let longHours = 0,
    lastFlush: number | null = null;
  return frames.map((f, i) => {
    longHours = long[i] != null && long[i]! >= V2.longShare ? longHours + 1 : 0;
    if (f.oi.change24 != null && f.oi.rank.value != null && f.oi.rank.value <= V2.flushRank)
      lastFlush = f.asOf;
    const since = lastFlush == null ? null : (f.asOf - lastFlush) / H;
    return {
      chg24: c24[i],
      chg168: c168[i],
      chg720: c720[i],
      rank24: r24[i],
      rank168: r168[i],
      rank720: r720[i],
      longHours,
      sinceFlush: since != null && since <= V2.flushLookback ? since : null,
      residual: res[i],
    };
  });
}

/** Section B and F conditions, in the research's Trial shape. One threshold each, one direction each. */
export function v2Trials(frames: Frame[], pts: V2Point[]): Trial[] {
  const out: Trial[] = [];
  const add = (family: string, id: string, direction: 1 | -1, description: string, active: Trial["active"]) =>
    out.push({ family, id, direction, description, active });
  const long = (f: Frame) => f.accounts.all.share?.long;
  const atLeast = (r: Rank, v: number) => r.value != null && r.value >= v;
  add("LONG80", "abs80", -1, "全账户多头占比 ≥ 80%", (f) => (long(f) ?? -1) >= V2.longShare);
  add("LONG80", "rank95", -1, "多头占比在自身历史 ≥ 95% 分位", (f) => atLeast(f.accounts.all.rank, V2.longRank));
  add("LONG80", "persist72", -1, "多头占比 ≥ 80% 已连续 ≥ 72 小时", (_, i) => pts[i].longHours >= V2.persistHours);
  add("LONG80", "chg24", -1, "24 小时增加量 ≥ 自身 95% 分位", (_, i) => atLeast(pts[i].rank24, V2.changeRank));
  add("LONG80", "chg168", -1, "7 天增加量 ≥ 自身 95% 分位", (_, i) => atLeast(pts[i].rank168, V2.changeRank));
  add("LONG80", "chg720", -1, "30 天增加量 ≥ 自身 95% 分位", (_, i) => atLeast(pts[i].rank720, V2.changeRank));
  for (const dir of [-1, 1] as const)
    add("RAI", `rai${dir}`, dir, dir === -1 ? "下跌背景中多头账户持续增加且 OI 增加" : "上涨背景中多头账户持续减少且 OI 增加", (f, i) =>
      rai(f, pts[i]) === dir,
    );
  for (const dir of [1, -1] as const)
    add("LFR", `lfr${dir}`, dir, dir === 1 ? "OI 出清后重新积累，价格向上" : "OI 出清后重新积累，价格向下", (f, i) =>
      lfr(f, pts[i]) === dir,
    );
  for (const dir of [-1, 1] as const)
    add("PRI", `pri${dir}`, dir, dir === -1 ? "合约强买但价格偏弱" : "合约强卖但价格偏强", (f, i) => pri(f, pts[i]) === dir);
  return out;
}

/** RAI: the direction it points to (−1 / +1), null when the inputs are missing, 0 when it does not hold. */
export function rai(f: Frame, p: V2Point): -1 | 0 | 1 | null {
  if (p.chg168 == null || p.chg24 == null || f.oi.change168 == null || f.background === "unknown") return null;
  if (f.oi.change168 <= 0) return 0;
  if (f.background === "down" && p.chg168 >= V2.raiPP && p.chg24 > 0) return -1;
  if (f.background === "up" && p.chg168 <= -V2.raiPP && p.chg24 < 0) return 1;
  return 0;
}
export function lfr(f: Frame, p: V2Point): -1 | 0 | 1 | null {
  if (f.oi.change24 == null || f.oi.rank.value == null || f.z24 == null) return null;
  if (p.sinceFlush == null || !(f.oi.change24 > 0 && f.oi.rank.value >= V2.rebuildRank)) return 0;
  return f.z24 > 0 ? 1 : f.z24 < 0 ? -1 : 0;
}
export function pri(f: Frame, p: V2Point): -1 | 0 | 1 | null {
  if (p.residual == null || f.perpRank.value == null) return null;
  if (f.perpRank.value >= V2.priBuyRank && p.residual <= -V2.priResidual) return -1;
  if (f.perpRank.value <= V2.priSellRank && p.residual >= V2.priResidual) return 1;
  return 0;
}

// ---- the six dimensions (description only) ----

export type DimKey = "accounts" | "leverage" | "flow" | "response" | "funding" | "external";
export type Phase = "enter" | "hold" | "ease" | "exit" | "none" | "invalid";
export interface Dim {
  key: DimKey;
  /** What it currently says, in the dimension's own words ("long", "build", "buy" …); null when nothing stands out. */
  direction: string | null;
  /** The reading it was decided from, in its unit. */
  value: number | null;
  unit: string;
  /** Change of the reading over 24 hours, in the same unit, when it has one. */
  speed: number | null;
  rank: { value: number | null; spanDays: number } | null;
  phase: Phase;
  /** When the current direction (or its absence) began. */
  since: number | null;
  /** Hours the current direction has held. */
  hours: number;
  quality: "ok" | "partial" | "missing";
  sources: string[];
}
type Reading = Omit<Dim, "phase" | "since" | "hours"> & { magnitude: number | null };
const span = (r: Rank) => ({ value: r.value, spanDays: Math.floor(r.spanHours / 24) });
const tilt = (v: number | null, hi: number, up: string, down: string) =>
  v == null ? null : v >= hi ? up : v <= 1 - hi ? down : null;

/** What each dimension reads in one frame. External spot demand is read at request time, not here. */
export function readings(f: Frame, p: V2Point): Reading[] {
  const all = f.accounts.all,
    top = f.accounts.topPosition;
  const accounts: Reading = {
    key: "accounts",
    direction: tilt(all.rank.value, V2.tiltRank, "long", "short"),
    value: all.share?.long ?? null,
    unit: "share",
    speed: all.change24,
    rank: span(all.rank),
    quality: !all.share ? "missing" : !top.share || all.rank.value == null ? "partial" : "ok",
    sources: ["binance-futures globalLongShortAccountRatio", "topLongShortPositionRatio"],
    magnitude: all.rank.value == null ? null : Math.abs(all.rank.value - 0.5),
  };
  const oiDir =
    f.oi.change24 == null || f.oi.rank.value == null
      ? null
      : f.oi.change24 > 0 && f.oi.rank.value >= RULES.buildRank
        ? "build"
        : f.oi.change24 < 0 && f.oi.rank.value <= RULES.reduceRank
          ? f.oi.rank.value <= RULES.flushRank
            ? "flush"
            : "reduce"
          : null;
  const leverage: Reading = {
    key: "leverage",
    direction: oiDir,
    value: f.oi.change24,
    unit: "return",
    speed: f.oi.change4,
    rank: span(f.oi.rank),
    quality: f.oi.value == null ? "missing" : f.oi.change24 == null || f.oi.rank.value == null ? "partial" : "ok",
    sources: ["binance-futures openInterestHist"],
    magnitude: f.oi.change24 == null ? null : Math.abs(f.oi.change24),
  };
  const flowDir = tilt(f.perpRank.value, V2.flowRank, "buy", "sell");
  const spotDir = tilt(f.spotRank.value, V2.flowRank, "buy", "sell");
  const flow: Reading = {
    key: "flow",
    direction: flowDir && spotDir && flowDir !== spotDir ? "mixed" : (flowDir ?? spotDir),
    value: f.perpFlow?.imbalance ?? null,
    unit: "imbalance",
    speed: f.spotFlow?.imbalance ?? null,
    rank: span(f.perpRank),
    quality: !f.perpFlow ? "missing" : !f.spotFlow || f.perpRank.value == null ? "partial" : "ok",
    sources: ["binance-futures klines taker volume", "binance-spot klines taker volume"],
    magnitude: f.perpRank.value == null ? null : Math.abs(f.perpRank.value - 0.5),
  };
  const response: Reading = {
    key: "response",
    direction:
      p.residual == null
        ? null
        : p.residual <= -V2.responseResidual
          ? "weaker"
          : p.residual >= V2.responseResidual
            ? "stronger"
            : null,
    value: p.residual,
    unit: "residual",
    speed: f.z4,
    rank: null,
    quality: p.residual == null ? (f.z4 == null ? "missing" : "partial") : "ok",
    sources: ["binance-futures klines"],
    magnitude: p.residual == null ? null : Math.abs(p.residual),
  };
  const fr = f.funding;
  const funding: Reading = {
    key: "funding",
    direction: fr?.rank.value == null ? null : tilt(fr.rank.value, V2.fundingRank, "longsPay", "shortsPay"),
    value: fr?.f8 ?? null,
    unit: "f8",
    speed: null,
    rank: fr ? span(fr.rank) : null,
    quality: !fr ? "missing" : fr.rank.value == null ? "partial" : "ok",
    sources: ["binance-futures fundingRate"],
    magnitude: fr?.rank.value == null ? null : Math.abs(fr.rank.value - 0.5),
  };
  return [accounts, leverage, flow, response, funding];
}

/**
 * The five frame-based dimensions over a timeline, with their phase. Missing data is "invalid" and breaks
 * nothing else. enter = began this hour; hold = held more than an hour; ease = still holds with a smaller
 * magnitude than V2.easeHours ago; exit = stopped within V2.exitHours; none = nothing stands out.
 */
export function dimsTimeline(frames: Frame[], pts: V2Point[]): Dim[][] {
  const track = new Map<DimKey, { dir: string | null; since: number | null; exitAt: number | null }>();
  const history: Reading[][] = [];
  return frames.map((f, i) => {
    const now = readings(f, pts[i]);
    history.push(now);
    return now.map((r, k) => {
      const t = track.get(r.key) ?? { dir: null, since: null, exitAt: null };
      let phase: Phase;
      if (r.quality === "missing") phase = "invalid";
      else {
        if (r.direction !== t.dir) {
          if (t.dir != null && r.direction == null) t.exitAt = f.asOf;
          t.dir = r.direction;
          t.since = f.asOf;
        }
        if (r.direction != null) {
          const before = history[i - V2.easeHours]?.[k];
          const eased =
            before?.direction === r.direction &&
            before.magnitude != null &&
            r.magnitude != null &&
            r.magnitude < before.magnitude;
          phase = t.since === f.asOf ? "enter" : eased ? "ease" : "hold";
        } else
          phase =
            t.exitAt != null && f.asOf - t.exitAt < V2.exitHours * H ? "exit" : "none";
      }
      track.set(r.key, t);
      const { magnitude: _m, ...rest } = r;
      return {
        ...rest,
        phase,
        since: t.since,
        hours: t.since == null ? 0 : Math.round((f.asOf - t.since) / H) + 1,
      };
    });
  });
}

/** What the V2 families say at one hour; stored with the state so the live record carries it too. */
export interface V2State {
  version: string;
  dims: Dim[];
  families: { rai: -1 | 0 | 1 | null; lfr: -1 | 0 | 1 | null; pri: -1 | 0 | 1 | null };
  point: V2Point;
}
export function v2States(frames: Frame[]): V2State[] {
  const pts = v2Timeline(frames),
    dims = dimsTimeline(frames, pts);
  return frames.map((f, i) => ({
    version: V2.version,
    dims: dims[i],
    families: { rai: rai(f, pts[i]), lfr: lfr(f, pts[i]), pri: pri(f, pts[i]) },
    point: pts[i],
  }));
}
