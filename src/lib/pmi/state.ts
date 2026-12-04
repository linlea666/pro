import type { Frame, MarketState, StateId } from "./types.ts";
import { RULES } from "./rules.ts";
type Tri = boolean | null;
const and = (...v: Tri[]): Tri =>
  v.includes(false) ? false : v.includes(null) ? null : true;
const or = (...v: Tri[]): Tri =>
  v.includes(true) ? true : v.includes(null) ? null : false;
const num = (v: number | null, p: (v: number) => boolean): Tri =>
  v == null ? null : p(v);
export function conditions(f: Frame) {
  const long = num(f.accounts.all.rank.value, (v) => v >= RULES.longRank),
    short = num(f.accounts.all.rank.value, (v) => v <= RULES.shortRank);
  const build = and(
    num(f.oi.change24, (v) => v > 0),
    num(f.oi.rank.value, (v) => v >= RULES.buildRank),
  );
  const reduce = and(
      num(f.oi.change24, (v) => v < 0),
      num(f.oi.rank.value, (v) => v <= RULES.reduceRank),
    ),
    flush = and(
      num(f.oi.change24, (v) => v < 0),
      num(f.oi.rank.value, (v) => v <= RULES.flushRank),
    );
  const strength = (which: "perp" | "spot", buy: boolean) =>
    and(
      num(
        (which === "perp" ? f.perpFlow : f.spotFlow)?.imbalance ?? null,
        (v) => (buy ? v > 0 : v < 0),
      ),
      num((which === "perp" ? f.perpRank : f.spotRank).value, (v) =>
        buy ? v >= RULES.buyRank : v <= RULES.sellRank,
      ),
    );
  const pb = strength("perp", true),
    ps = strength("perp", false),
    sb = strength("spot", true),
    ss = strength("spot", false);
  const up = f.local === "unknown" ? null : f.local === "up",
    down = f.local === "unknown" ? null : f.local === "down",
    flat = f.local === "unknown" ? null : f.local === "flat";
  const upBg = f.background === "unknown" ? null : f.background === "up",
    downBg = f.background === "unknown" ? null : f.background === "down";
  const buyAbsorbed = and(pb, down),
    sellAbsorbed = and(ps, up);
  const rules: Record<StateId, Tri> = {
    S00: false,
    S01: and(
      downBg,
      down,
      long,
      num(f.accounts.all.change24, (v) => v >= RULES.risePP),
      build,
    ),
    S02: and(
      upBg,
      up,
      short,
      num(f.accounts.all.change24, (v) => v <= -RULES.risePP),
      build,
    ),
    S03: and(down, reduce),
    S04: and(up, reduce),
    S05: and(up, build, pb, sb),
    S06: and(down, build, ps, ss),
    S07: and(up, build, pb, ss),
    S08: and(down, build, ps, sb),
    S09: and(long, build, pb, or(flat, down), ss),
    S10: and(short, build, ps, or(flat, up), sb),
    S11: and(
      or(downBg, f.recentDown),
      sb,
      or(sellAbsorbed, f.sweepLow),
      or(flush, short),
    ),
    S12: and(
      or(upBg, f.recentUp),
      ss,
      or(buyAbsorbed, f.sweepHigh),
      or(flush, long),
    ),
  };
  return {
    long,
    short,
    build,
    reduce,
    flush,
    pb,
    ps,
    sb,
    ss,
    buyAbsorbed,
    sellAbsorbed,
    rules,
  };
}
export function classify(f: Frame): MarketState {
  const c = conditions(f);
  const tags = (Object.keys(c.rules) as StateId[]).filter(
    (id) => c.rules[id] === true,
  );
  const confirmedReversal =
    (tags.includes("S11") && f.breakUp === true) ||
    (tags.includes("S12") && f.breakDown === true);
  let primary: MarketState["primary"] = "S00";
  const conflicts: string[] = [];
  const groups: StateId[][] = [
    ...(confirmedReversal ? [["S11", "S12"] as StateId[]] : []),
    ["S01", "S02"],
    ["S09", "S10"],
    ["S03", "S04"],
    ["S05", "S06"],
    ["S07", "S08"],
  ];
  for (const group of groups) {
    const hit = group.filter((id) => tags.includes(id));
    if (hit.length) {
      primary = hit.length > 1 ? "conflict" : hit[0];
      if (hit.length > 1)
        conflicts.push(`同级条件同时满足：${hit.join(" / ")}`);
      break;
    }
  }
  if (f.missing.length) primary = "unknown";
  if ((c.pb && c.ss) || (c.ps && c.sb))
    conflicts.push("现货与合约主动成交方向分歧");
  return {
    primary,
    tags,
    confirmedReversal,
    accountCrowding:
      c.long === null
        ? "unknown"
        : c.long
          ? "long"
          : c.short
            ? "short"
            : "normal",
    oiCycle:
      c.build === null || c.reduce === null
        ? "unknown"
        : c.flush
          ? "flushCandidate"
          : c.reduce
            ? "reduce"
            : c.build
              ? "build"
              : "normal",
    priceResponse:
      c.buyAbsorbed === null || c.sellAbsorbed === null
        ? "unknown"
        : c.buyAbsorbed
          ? "buyAbsorbed"
          : c.sellAbsorbed
            ? "sellAbsorbed"
            : "normal",
    spotFlow:
      c.sb === null || c.ss === null
        ? "unknown"
        : c.sb
          ? "strongBuy"
          : c.ss
            ? "strongSell"
            : "normal",
    conflicts,
    invalidation: [
      "账户拥挤、OI变化、独立价格背景或现货强弱不再满足时，重新评估。",
      "反转候选若收盘跌破候选低点（上方候选则突破高点），或现货支持消失，即失效。",
    ],
    nextObservations: [
      "观察 OI 是否继续增加或退出；不推断新增仓位方向。",
      "观察现货主动成交和两根小时收盘是否维持此前24小时突破。",
    ],
  };
}
/** Pure transition layer shared by replay/research/live; candidates cannot be confirmed retroactively. */
export function stateTimeline(frames: Frame[]) {
  let lower: { level: number; floor: number } | null = null,
    upper: { level: number; ceiling: number } | null = null;
  return frames.map((f) => {
    const s = classify(f),
      c = conditions(f);
    if (lower && (f.price == null || f.price < lower.floor || c.sb !== true))
      lower = null;
    if (upper && (f.price == null || f.price > upper.ceiling || c.ss !== true))
      upper = null;
    if (s.tags.includes("S11") && f.price != null)
      lower ??= { level: f.price, floor: f.price };
    if (s.tags.includes("S12") && f.price != null)
      upper ??= { level: f.price, ceiling: f.price };
    if (lower && f.breakUp && c.sb) {
      s.confirmedReversal = true;
      if (!s.tags.includes("S11")) s.tags.push("S11");
      if (!f.missing.length) s.primary = "S11";
    }
    if (upper && f.breakDown && c.ss) {
      s.confirmedReversal = true;
      if (!s.tags.includes("S12")) s.tags.push("S12");
      if (!f.missing.length)
        s.primary = s.primary === "S11" ? "conflict" : "S12";
    }
    return s;
  });
}
/** All state entries/exits persisted; re-entry eligible after 4 consecutive absent hours. */
export function stateEvents(frames: Frame[], states: MarketState[]) {
  const absent = new Map<StateId, number>();
  let previous: StateId[] = [];
  const events: {
    asOf: number;
    type: "enter" | "exit";
    state: StateId;
    eligible: boolean;
  }[] = [];
  frames.forEach((f, i) => {
    const tags = states[i].tags;
    for (const id of previous)
      if (!tags.includes(id))
        events.push({ asOf: f.asOf, type: "exit", state: id, eligible: false });
    for (const id of tags)
      if (!previous.includes(id))
        events.push({
          asOf: f.asOf,
          type: "enter",
          state: id,
          eligible: (absent.get(id) ?? Infinity) >= RULES.eventExitHours,
        });
    for (let n = 1; n <= 12; n++) {
      const id = `S${String(n).padStart(2, "0")}` as StateId;
      absent.set(id, tags.includes(id) ? 0 : (absent.get(id) ?? 4) + 1);
    }
    previous = tags;
  });
  return events;
}
