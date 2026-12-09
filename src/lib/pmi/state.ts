import type { Candidate, Frame, MarketState, StateId } from "./types.ts";
import { RULES, CONFIRM } from "./rules.ts";
import { v2States } from "./v2.ts";

export type Tri = boolean | null;
const and = (...v: Tri[]): Tri =>
  v.includes(false) ? false : v.includes(null) ? null : true;
const or = (...v: Tri[]): Tri =>
  v.includes(true) ? true : v.includes(null) ? null : false;
const num = (v: number | null, p: (v: number) => boolean): Tri =>
  v == null ? null : p(v);

/** One condition of a state rule, carrying everything an evidence row needs. */
export interface Atom {
  id: string;
  label: string;
  feature: string;
  value: number | null;
  unit: string;
  window: string;
  threshold: string;
  tri: Tri;
  source: string;
  observedAt: number | null;
  availableAt: number | null;
  /** Leaf conditions behind a composite atom. */
  parts?: Atom[];
}
export interface StateDetail {
  /** The state holds when every group holds; a group holds when any of its atoms holds. */
  groups: Atom[][];
}
export const STATE_IDS: StateId[] = [
  "S00",
  "S01",
  "S02",
  "S03",
  "S04",
  "S05",
  "S06",
  "S07",
  "S08",
  "S09",
  "S10",
  "S11",
  "S12",
];
export const MIRROR: Record<StateId, StateId> = {
  S00: "S00",
  S01: "S02",
  S02: "S01",
  S03: "S04",
  S04: "S03",
  S05: "S06",
  S06: "S05",
  S07: "S08",
  S08: "S07",
  S09: "S10",
  S10: "S09",
  S11: "S12",
  S12: "S11",
};

const atom = (
  id: string,
  label: string,
  feature: string,
  value: number | null,
  unit: string,
  window: string,
  threshold: string,
  tri: Tri,
  source: string,
  observedAt: number | null,
  availableAt: number | null,
): Atom => ({
  id,
  label,
  feature,
  value,
  unit,
  window,
  threshold,
  tri,
  source,
  observedAt,
  availableAt,
});
const group = (id: string, label: string, parts: Atom[]): Atom => ({
  id,
  label,
  feature: parts[0].feature,
  value: parts[0].value,
  unit: parts[0].unit,
  window: parts[0].window,
  threshold: parts.map((p) => p.threshold).join(" 且 "),
  tri: and(...parts.map((p) => p.tri)),
  source: parts[0].source,
  observedAt: parts[0].observedAt,
  availableAt: parts[0].availableAt,
  parts,
});

const FUTURES = "binance-futures";
const SPOT = "binance-spot";

function atomsOf(f: Frame) {
  const acc = f.accounts.all,
    oi = f.oi,
    perp = f.perpFlow?.imbalance ?? null,
    spot = f.spotFlow?.imbalance ?? null;
  const leaf = {
    long: atom(
      "longCrowd",
      "全账户多头占比排在自身历史 95% 分位以上",
      "allAccountRank",
      acc.rank.value,
      "rank",
      "365天",
      "≥95%",
      num(acc.rank.value, (v) => v >= RULES.longRank),
      FUTURES,
      acc.at,
      acc.availableAt,
    ),
    short: atom(
      "shortCrowd",
      "全账户多头占比排在自身历史 5% 分位以下（空头拥挤）",
      "allAccountRank",
      acc.rank.value,
      "rank",
      "365天",
      "≤5%",
      num(acc.rank.value, (v) => v <= RULES.shortRank),
      FUTURES,
      acc.at,
      acc.availableAt,
    ),
    rise: atom(
      "longRise",
      "全账户多头占比 24 小时增加 3 个百分点以上",
      "accountChange24",
      acc.change24,
      "pp",
      "24h",
      "≥+3pp",
      num(acc.change24, (v) => v >= RULES.risePP),
      FUTURES,
      acc.at,
      acc.availableAt,
    ),
    fall: atom(
      "shortRise",
      "全账户多头占比 24 小时减少 3 个百分点以上",
      "accountChange24",
      acc.change24,
      "pp",
      "24h",
      "≤-3pp",
      num(acc.change24, (v) => v <= -RULES.risePP),
      FUTURES,
      acc.at,
      acc.availableAt,
    ),
    oiUp: atom(
      "oiUp",
      "未平仓合约数量 24 小时增加",
      "oiChange24",
      oi.change24,
      "return",
      "24h",
      ">0",
      num(oi.change24, (v) => v > 0),
      FUTURES,
      oi.at,
      f.asOf,
    ),
    oiDown: atom(
      "oiDown",
      "未平仓合约数量 24 小时减少",
      "oiChange24",
      oi.change24,
      "return",
      "24h",
      "<0",
      num(oi.change24, (v) => v < 0),
      FUTURES,
      oi.at,
      f.asOf,
    ),
    oiBuildRank: atom(
      "oiBuildRank",
      "OI 24 小时变化排在自身历史 70% 分位以上",
      "oiRank",
      oi.rank.value,
      "rank",
      "90天",
      "≥70%",
      num(oi.rank.value, (v) => v >= RULES.buildRank),
      FUTURES,
      oi.at,
      f.asOf,
    ),
    oiReduceRank: atom(
      "oiReduceRank",
      "OI 24 小时变化排在自身历史 30% 分位以下",
      "oiRank",
      oi.rank.value,
      "rank",
      "90天",
      "≤30%",
      num(oi.rank.value, (v) => v <= RULES.reduceRank),
      FUTURES,
      oi.at,
      f.asOf,
    ),
    oiFlushRank: atom(
      "oiFlushRank",
      "OI 24 小时变化排在自身历史 10% 分位以下",
      "oiRank",
      oi.rank.value,
      "rank",
      "90天",
      "≤10%",
      num(oi.rank.value, (v) => v <= RULES.flushRank),
      FUTURES,
      oi.at,
      f.asOf,
    ),
    perpBuy: atom(
      "perpBuy",
      "合约主动买多于主动卖（4 小时）",
      "perpImbalance",
      perp,
      "imbalance",
      "4h",
      ">0",
      num(perp, (v) => v > 0),
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    perpSell: atom(
      "perpSell",
      "合约主动卖多于主动买（4 小时）",
      "perpImbalance",
      perp,
      "imbalance",
      "4h",
      "<0",
      num(perp, (v) => v < 0),
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    perpBuyRank: atom(
      "perpBuyRank",
      "合约主动成交不平衡排在自身历史 80% 分位以上",
      "perpRank",
      f.perpRank.value,
      "rank",
      "90天",
      "≥80%",
      num(f.perpRank.value, (v) => v >= RULES.buyRank),
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    perpSellRank: atom(
      "perpSellRank",
      "合约主动成交不平衡排在自身历史 20% 分位以下",
      "perpRank",
      f.perpRank.value,
      "rank",
      "90天",
      "≤20%",
      num(f.perpRank.value, (v) => v <= RULES.sellRank),
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    spotBuy: atom(
      "spotBuy",
      "现货主动买多于主动卖（4 小时）",
      "spotImbalance",
      spot,
      "imbalance",
      "4h",
      ">0",
      num(spot, (v) => v > 0),
      SPOT,
      f.confirmedAt,
      f.asOf,
    ),
    spotSell: atom(
      "spotSell",
      "现货主动卖多于主动买（4 小时）",
      "spotImbalance",
      spot,
      "imbalance",
      "4h",
      "<0",
      num(spot, (v) => v < 0),
      SPOT,
      f.confirmedAt,
      f.asOf,
    ),
    spotBuyRank: atom(
      "spotBuyRank",
      "现货主动成交不平衡排在自身历史 80% 分位以上",
      "spotRank",
      f.spotRank.value,
      "rank",
      "90天",
      "≥80%",
      num(f.spotRank.value, (v) => v >= RULES.buyRank),
      SPOT,
      f.confirmedAt,
      f.asOf,
    ),
    spotSellRank: atom(
      "spotSellRank",
      "现货主动成交不平衡排在自身历史 20% 分位以下",
      "spotRank",
      f.spotRank.value,
      "rank",
      "90天",
      "≤20%",
      num(f.spotRank.value, (v) => v <= RULES.sellRank),
      SPOT,
      f.confirmedAt,
      f.asOf,
    ),
    up4: atom(
      "up4",
      "4 小时价格上行",
      "z4",
      f.z4,
      "z",
      "4h",
      "z4≥0.75",
      f.local === "unknown" ? null : f.local === "up",
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    down4: atom(
      "down4",
      "4 小时价格下行",
      "z4",
      f.z4,
      "z",
      "4h",
      "z4≤-0.75",
      f.local === "unknown" ? null : f.local === "down",
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    flat4: atom(
      "flat4",
      "4 小时价格平稳",
      "z4",
      f.z4,
      "z",
      "4h",
      "|z4|<0.75",
      f.local === "unknown" ? null : f.local === "flat",
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    upBg: atom(
      "upBg",
      "24 小时与 7 天价格背景上行",
      "z24",
      f.z24,
      "z",
      "24h",
      "z24≥1 且 z168>0",
      f.background === "unknown" ? null : f.background === "up",
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    downBg: atom(
      "downBg",
      "24 小时与 7 天价格背景下行",
      "z24",
      f.z24,
      "z",
      "24h",
      "z24≤-1 且 z168<0",
      f.background === "unknown" ? null : f.background === "down",
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    sweepLow: atom(
      "sweepLow",
      "跌破前 7 天低点后又收回来（独立扫低）",
      "sweepLowLevel",
      f.sweepLowLevel,
      "price",
      "7天",
      "最低价<前7天低点 且 收盘≥前7天低点",
      f.sweepLow,
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    sweepHigh: atom(
      "sweepHigh",
      "突破前 7 天高点后又收回来（独立扫高）",
      "sweepHighLevel",
      f.sweepHighLevel,
      "price",
      "7天",
      "最高价>前7天高点 且 收盘≤前7天高点",
      f.sweepHigh,
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    recentDown: atom(
      "recentDown",
      "最近 24 小时内出现过下行背景",
      "recentDown",
      null,
      "flag",
      "24h",
      "过去 24 根内出现过",
      f.recentDown,
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
    recentUp: atom(
      "recentUp",
      "最近 24 小时内出现过上行背景",
      "recentUp",
      null,
      "flag",
      "24h",
      "过去 24 根内出现过",
      f.recentUp,
      FUTURES,
      f.confirmedAt,
      f.asOf,
    ),
  };
  return {
    ...leaf,
    build: group("build", "未平仓合约在积累", [leaf.oiUp, leaf.oiBuildRank]),
    reduce: group("reduce", "未平仓合约在退出", [leaf.oiDown, leaf.oiReduceRank]),
    flush: group("flush", "未平仓合约明显出清", [leaf.oiDown, leaf.oiFlushRank]),
    pb: group("perpBuyStrong", "合约主动买盘强", [leaf.perpBuy, leaf.perpBuyRank]),
    ps: group("perpSellStrong", "合约主动卖盘强", [leaf.perpSell, leaf.perpSellRank]),
    sb: group("spotBuyStrong", "现货主动买盘强", [leaf.spotBuy, leaf.spotBuyRank]),
    ss: group("spotSellStrong", "现货主动卖盘强", [leaf.spotSell, leaf.spotSellRank]),
    buyAbsorbed: group("buyAbsorbed", "合约买盘强但价格仍下行（疑似被卖方吸收）", [
      leaf.perpBuy,
      leaf.perpBuyRank,
      leaf.down4,
    ]),
    sellAbsorbed: group("sellAbsorbed", "合约卖盘强但价格仍上行（疑似被买方吸收）", [
      leaf.perpSell,
      leaf.perpSellRank,
      leaf.up4,
    ]),
  };
}
type Atoms = ReturnType<typeof atomsOf>;

function rulesOf(a: Atoms): Record<StateId, StateDetail> {
  return {
    S00: { groups: [] },
    S01: { groups: [[a.downBg], [a.down4], [a.long], [a.rise], [a.build]] },
    S02: { groups: [[a.upBg], [a.up4], [a.short], [a.fall], [a.build]] },
    // flush is a stricter subset of reduce, so listing both keeps the wording without changing the test
    S03: { groups: [[a.down4], [a.reduce, a.flush]] },
    S04: { groups: [[a.up4], [a.reduce, a.flush]] },
    S05: { groups: [[a.up4], [a.build], [a.pb], [a.sb]] },
    S06: { groups: [[a.down4], [a.build], [a.ps], [a.ss]] },
    S07: { groups: [[a.up4], [a.build], [a.pb], [a.ss]] },
    S08: { groups: [[a.down4], [a.build], [a.ps], [a.sb]] },
    S09: { groups: [[a.long], [a.build], [a.pb], [a.flat4, a.down4], [a.ss]] },
    S10: { groups: [[a.short], [a.build], [a.ps], [a.flat4, a.up4], [a.sb]] },
    S11: {
      groups: [
        [a.downBg, a.recentDown],
        [a.sb],
        [a.sellAbsorbed, a.sweepLow],
        [a.flush, a.short],
      ],
    },
    S12: {
      groups: [
        [a.upBg, a.recentUp],
        [a.ss],
        [a.buyAbsorbed, a.sweepHigh],
        [a.flush, a.long],
      ],
    },
  };
}
export const triOf = (d: StateDetail): Tri =>
  d.groups.length ? and(...d.groups.map((g) => or(...g.map((x) => x.tri)))) : false;

/** Every condition of every state, with the reading it was decided from. Pure. */
export function details(f: Frame): Record<StateId, StateDetail> {
  return rulesOf(atomsOf(f));
}

export function conditions(f: Frame) {
  const a = atomsOf(f),
    d = rulesOf(a);
  const rules = Object.fromEntries(
    STATE_IDS.map((id) => [id, triOf(d[id])]),
  ) as Record<StateId, Tri>;
  return {
    long: a.long.tri,
    short: a.short.tri,
    build: a.build.tri,
    reduce: a.reduce.tri,
    flush: a.flush.tri,
    pb: a.pb.tri,
    ps: a.ps.tri,
    sb: a.sb.tri,
    ss: a.ss.tri,
    buyAbsorbed: a.buyAbsorbed.tri,
    sellAbsorbed: a.sellAbsorbed.tri,
    rules,
  };
}

/**
 * Classification only. A candidate is never confirmed here: confirmation needs the transition layer in
 * stateTimeline(), because it depends on the hours since the candidate appeared.
 */
export function classify(f: Frame): MarketState {
  const c = conditions(f);
  const tags = STATE_IDS.filter((id) => c.rules[id] === true);
  let primary: MarketState["primary"] = "S00";
  const conflicts: string[] = [];
  const groups: StateId[][] = [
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
  // unknown is scoped to the conditions: a state that needs a reading we do not have stays undecided,
  // while a state whose own conditions are all decided is never downgraded by an unrelated gap.
  if (primary === "S00") {
    const undecided = STATE_IDS.filter(
      (id) => id !== "S00" && c.rules[id] === null,
    );
    if (undecided.length) primary = "unknown";
  }
  if ((c.pb && c.ss) || (c.ps && c.sb))
    conflicts.push("现货与合约主动成交方向分歧");
  const pp = f.divergence.pp;
  return {
    primary,
    tags,
    confirmedReversal: false,
    accountCrowding:
      c.long === null
        ? "unknown"
        : c.long
          ? "long"
          : c.short
            ? "short"
            : "normal",
    positioningDivergence:
      pp == null ? "unknown" : pp > 0 ? "longAccountTilt" : pp < 0 ? "shortAccountTilt" : "none",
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
        : (c.pb && c.ss) || (c.ps && c.sb)
          ? "mixed"
          : c.sb
            ? "strongBuy"
            : c.ss
              ? "strongSell"
              : "normal",
    conflicts,
    invalidation: [
      "账户拥挤、OI变化、独立价格背景或现货强弱不再满足时，重新评估。",
      "反转候选若收盘跌破候选低点（上方候选则突破高点），或现货强买不再满足，即失效。",
    ],
    nextObservations: [
      "观察 OI 是否继续增加或退出；不推断新增仓位方向。",
      "观察现货主动成交和两根小时收盘是否维持此前24小时突破。",
    ],
  };
}

/**
 * Pure transition layer shared by replay / research / live. A candidate cannot be confirmed retroactively.
 *
 * CONFIRM 1.2.0, per side (lower = S11, upper = S12, mirrored):
 * - created when the S11 condition holds, no candidate is open on that side, and the condition has been
 *   absent for at least CONFIRM.rearmHours since the previous candidate ended (the first one needs no wait);
 * - confirmed at most once: two consecutive 1h closes beyond the previous 24h extreme with spot order flow
 *   not reversed; the confirmation ends the candidate;
 * - invalidated by a missing close or a close below its level (the lower of the creating close and its
 *   sweep low);
 * - expired when not confirmed within CONFIRM.ttlHours of its creation.
 */
export function stateTimeline(frames: Frame[]) {
  const sides = {
    lower: { open: null as Candidate | null, absent: Infinity },
    upper: { open: null as Candidate | null, absent: Infinity },
  };
  const v2 = v2States(frames);
  return frames.map((f, i) => {
    const s = classify(f),
      c = conditions(f);
    const step = (side: "lower" | "upper"): Candidate | null => {
      const st = sides[side],
        tag: StateId = side === "lower" ? "S11" : "S12";
      const present = s.tags.includes(tag);
      let shown: Candidate | null = null;
      const end = (status: Candidate["status"]) => {
        shown = { ...st.open!, status, endedAt: f.asOf };
        st.open = null;
        st.absent = present ? 0 : 1;
      };
      if (st.open) {
        const beyond =
          f.price == null ||
          (side === "lower" ? f.price < st.open.level : f.price > st.open.level);
        const turn =
          side === "lower"
            ? f.breakUp === true && c.ss === false
            : f.breakDown === true && c.sb === false;
        if (beyond) end("invalidated");
        else if (turn) {
          shown = { ...st.open, status: "confirmed", confirmedAt: f.asOf, endedAt: f.asOf };
          st.open = null;
          st.absent = present ? 0 : 1;
        } else if (f.asOf >= st.open.expiresAt) end("expired");
        else shown = st.open;
        return shown;
      }
      if (present && f.price != null && st.absent >= CONFIRM.rearmHours) {
        const level =
          side === "lower"
            ? Math.min(f.price, f.sweepLowLevel ?? Infinity)
            : Math.max(f.price, f.sweepHighLevel ?? -Infinity);
        st.open = {
          id: `${tag}@${f.asOf}`,
          side,
          createdAt: f.asOf,
          expiresAt: f.asOf + CONFIRM.ttlHours * 3600,
          level,
          status: "active",
          confirmedAt: null,
          endedAt: null,
        };
        return st.open;
      }
      st.absent = present ? 0 : st.absent + 1;
      return null;
    };
    const lower = step("lower"),
      upper = step("upper");
    const longTurn = lower?.status === "confirmed",
      shortTurn = upper?.status === "confirmed";
    if (longTurn) {
      s.confirmedReversal = true;
      if (!s.tags.includes("S11")) s.tags.push("S11");
    }
    if (shortTurn) {
      s.confirmedReversal = true;
      if (!s.tags.includes("S12")) s.tags.push("S12");
    }
    if (longTurn && shortTurn) {
      s.primary = "conflict";
      s.conflicts.push("下方与上方反转候选同时确认");
    } else if (longTurn) s.primary = "S11";
    else if (shortTurn) s.primary = "S12";
    s.candidates = { lower, upper };
    s.v2 = v2[i];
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
