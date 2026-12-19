import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import ts from "typescript";
import {
  shares,
  pp,
  fundingCost,
  marginCost,
  flow,
  oiChange,
  rollingRanks,
  premium,
  metricAvailableAt,
  barAvailableAt,
  fundingAvailableAt,
} from "../src/lib/pmi/math.ts";
import {
  parsePerpMetrics,
  parsePmiBars,
  parsePmiFunding,
} from "../src/lib/data/pmi-metrics.ts";
import { computeFrames } from "../src/lib/pmi/features.ts";
import { classify, conditions, stateEvents, stateTimeline } from "../src/lib/pmi/state.ts";
import { evidence, reversalWatch } from "../src/lib/pmi/evidence.ts";
import { rankWindow, sixQuestions, environment, externalDim, invalidation, timeline } from "../src/lib/pmi/display.ts";
import { V2, v2Timeline, v2Trials, dimsTimeline, rai, lfr, pri } from "../src/lib/pmi/v2.ts";
import { RULES, CONFIRM, ENGINE_VERSION, PLAIN } from "../src/lib/pmi/rules.ts";
const PLAIN_RANK: string = PLAIN.rank.plain;
import {
  trials,
  evaluateTrade,
  firstTouch,
  bhAdjust,
  splitAt,
  selectEvents,
  interval,
} from "../src/lib/pmi/research.ts";
import type {
  Bar,
  Observation,
  Frame,
  RawInput,
} from "../src/lib/pmi/types.ts";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pmi-"));
process.env.PMI_REPLAY = "0";
const { migrate, SCHEMA_VERSION, getDb } =
  await import("../src/lib/server/db.ts");
const { storeMetrics, storeBars, storeFunding } =
  await import("../src/lib/pmi/store.ts");
const {
  parseQuery,
  researchReport,
  dashboard,
  realtimePrice,
  series,
} = await import("../src/lib/pmi/page.ts");
const { acquireLease, missingSlots, fetchMetric } = await import("../src/lib/pmi/sync.ts");
const { readRaw, readBars, readFunding, dataHealth, refreshDataHealth } = await import("../src/lib/pmi/adapters.ts");
const {
  computeAndStoreStates,
  readState,
  pointOf,
  inputHash,
  stateJobDue,
  readLive,
  computeAndStoreReplay,
  readReplay,
  readStates,
  readPoints,
  seriesPoint,
} = await import("../src/lib/pmi/states.ts");
const { importReport } = await import("../src/lib/pmi/report.ts");
const { recordLatestEvent } = await import("../src/lib/pmi/events.ts");
const rank = (value: number | null, median: number | null = null) => ({
  value,
  n: 8760,
  spanHours: 8760,
  coverage: 1,
  median,
});
function observation(value: number, t = 86400): Observation {
  return {
    source: "binance-futures",
    symbol: "BTCUSDT",
    metric: "oi",
    period: 900,
    t,
    availableAt: t + 900,
    value,
    origin: "archive",
    availability: "estimated",
    quality: "valid",
    rawRef: "fixture",
  };
}
function bar(t: number, c = 100): Bar {
  return {
    source: "binance-futures",
    t,
    o: c,
    h: c * 1.01,
    l: c * 0.99,
    c,
    v: 100,
    tbv: 42,
    availableAt: t + 4500,
    availability: "estimated",
    rawRef: "fixture",
  };
}
function frame(): Frame {
  const account = {
    share: shares(4.88),
    change24: 0,
    change168: 0,
    rank: rank(0.5),
    at: 100000,
    availableAt: 100900,
    origin: "archive" as const,
  };
  return {
    asOf: 100900,
    confirmedAt: 100000,
    price: 100,
    background: "range",
    local: "flat",
    sigma: 0.01,
    z4: 0,
    z24: 0,
    z168: 0,
    accounts: {
      all: { ...account },
      topAccount: { ...account },
      topPosition: { ...account },
    },
    divergence: { d1: 0, d2: 0, d: 0, pp: 0 },
    oi: {
      value: 100000,
      before24: 100000,
      change4: 0,
      change24: 0,
      change168: 0,
      rank: rank(0.5),
      at: 100000,
      origin: "archive" as const,
    },
    perpFlow: { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 },
    spotFlow: { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 },
    perpRank: rank(0.5),
    spotRank: rank(0.5),
    funding: null,
    sweepLow: false,
    sweepHigh: false,
    sweepLowLevel: null,
    sweepHighLevel: null,
    breakUp: false,
    breakDown: false,
    recentDown: false,
    recentUp: false,
    crowdHours: 0,
    quadrant: null,
    missing: [],
  };
}
function setFlow(f: Frame, p: number, s: number) {
  f.perpFlow = {
    buyShare: (p + 1) / 2,
    imbalance: p,
    delta: p * 100,
    volume: 100,
  };
  f.spotFlow = {
    buyShare: (s + 1) / 2,
    imbalance: s,
    delta: s * 100,
    volume: 100,
  };
  f.perpRank = rank(p > 0 ? 0.9 : p < 0 ? 0.1 : 0.5);
  f.spotRank = rank(s > 0 ? 0.9 : s < 0 ? 0.1 : 0.5);
}
function build(f: Frame) {
  f.oi.change24 = 0.086;
  f.oi.rank = rank(0.8);
}
function crowd(f: Frame, long = true) {
  f.accounts.all.rank = rank(long ? 0.98 : 0.02);
  f.accounts.all.change24 = long ? 3.1 : -3.1;
}
function mirror(f: Frame) {
  const g = structuredClone(f);
  g.background =
    f.background === "down"
      ? "up"
      : f.background === "up"
        ? "down"
        : f.background;
  g.local = f.local === "down" ? "up" : f.local === "up" ? "down" : f.local;
  g.z4 = f.z4 == null ? null : -f.z4;
  g.accounts.all.rank = rank(
    f.accounts.all.rank.value == null ? null : 1 - f.accounts.all.rank.value,
  );
  g.accounts.all.change24 =
    f.accounts.all.change24 == null ? null : -f.accounts.all.change24;
  setFlow(g, -(f.perpFlow?.imbalance ?? 0), -(f.spotFlow?.imbalance ?? 0));
  g.sweepHigh = f.sweepLow;
  g.sweepLow = f.sweepHigh;
  g.sweepHighLevel = f.sweepLowLevel;
  g.sweepLowLevel = f.sweepHighLevel;
  g.recentDown = f.recentUp;
  g.recentUp = f.recentDown;
  return g;
}
test("T01 ratio conversions, raw shares preferred, 100/0 boundaries, invalid values", () => {
  for (const [r, p] of [
    [4, 0.8],
    [1, 0.5],
    [0.25, 0.2],
  ])
    assert.equal(shares(r)!.long, p);
  assert.equal((shares(4.88)!.long * 100).toFixed(1), "83.0");
  for (const r of [0, -1, NaN, Infinity]) assert.equal(shares(r), null);
  assert.deepEqual(shares(null, 1, 0), { long: 1, short: 0, ratio: null });
  assert.equal(shares(4, 0.5, 0.5), null);
  assert.equal(shares(4, 0.8, 0.2)!.long, 0.8);
  assert.equal(shares(null, NaN, 0), null);
});
test("T02 percentage points do not become relative percent or logarithmic divergence", () => {
  assert.ok(Math.abs(pp(0.83, 0.8) - 3) < 1e-12);
  assert.ok(Math.abs(pp(0.83, 0.54) - 29) < 1e-12);
  assert.notEqual(pp(0.83, 0.54), Math.log(4.88) - Math.log(0.54 / 0.46));
});
test("T03 base OI only, anchor tolerance and source separation", () => {
  assert.ok(
    Math.abs(
      oiChange(observation(108600), observation(100000, 0), 0)! - 0.086,
    ) < 1e-12,
  );
  assert.equal(oiChange(observation(1), null, 0), null);
  assert.equal(
    oiChange(
      observation(1),
      { ...observation(2), source: "binance-spot" },
      86400,
    ),
    null,
  );
  assert.equal(
    oiChange(observation(1), { ...observation(2), metric: "oiUsd" }, 86400),
    null,
  );
  assert.equal(oiChange(observation(1), observation(2, 0), 3601), null);
});
test("T04 settled funding math with changing intervals and sign", () => {
  const c = fundingCost(0.00008, 8);
  assert.ok(Math.abs(c.cost - 0.8) < 1e-12);
  assert.ok(Math.abs(c.daily! - 2.4) < 1e-12);
  assert.equal(fundingCost(0.00008, 4).f8, 0.00016);
  assert.ok(fundingCost(-0.00008, 8).cost < 0);
  assert.equal(fundingCost(0.00008, null).f8, null);
  // R4: the same settled cost as a share of the margin behind the position
  assert.ok(Math.abs(marginCost(0.00008, 8, 10)! - 0.0024) < 1e-12);
  assert.equal(marginCost(0.00008, null, 10), null);
});
test("T04 a REST settlement keeps a null interval until the archive proves it", () => {
  const d = getDb();
  const rest = {
    t: 1_600_000_000,
    rate: 0.0001,
    intervalHours: null,
    availableAt: 1_600_000_100,
    availability: "received" as const,
    rawRef: "rest:fundingRate; interval unknown",
  };
  assert.equal(storeFunding([rest]), 1);
  assert.equal(
    (
      d
        .prepare("SELECT interval_hours FROM pmi_funding WHERE t=?")
        .get(rest.t) as { interval_hours: number | null }
    ).interval_hours,
    null,
  );
  // the archive row for the same settlement supplies the interval and the estimated availability
  assert.equal(
    storeFunding([
      {
        t: rest.t,
        rate: 0.0001,
        intervalHours: 8,
        availableAt: rest.t + 900,
        availability: "estimated",
        rawRef: "archive:hash",
      },
    ]),
    1,
  );
  const row = d
    .prepare("SELECT interval_hours,availability FROM pmi_funding WHERE t=?")
    .get(rest.t) as { interval_hours: number; availability: string };
  assert.equal(row.interval_hours, 8);
  assert.equal(row.availability, "estimated");
  // a settled rate never changes: the conflict is recorded, not applied
  const before = (
    d.prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as { n: number }
  ).n;
  assert.equal(
    storeFunding([
      {
        t: rest.t,
        rate: 0.0009,
        intervalHours: 8,
        availableAt: 1_600_000_200,
        availability: "received",
        rawRef: "rest:fundingRate",
      },
    ]),
    0,
  );
  assert.equal(
    (d.prepare("SELECT rate FROM pmi_funding WHERE t=?").get(rest.t) as {
      rate: number;
    }).rate,
    0.0001,
  );
  assert.equal(
    (
      d.prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as { n: number }
    ).n,
    before + 1,
  );
});
test("T05 taker volume, gaps, zero activity, and source validity", () => {
  const x = flow([bar(0)], 1, 3600)!;
  assert.equal(x.buyShare, 0.42);
  assert.equal(x.delta, -16);
  assert.equal(flow([{ ...bar(0), tbv: null }], 1, 3600), null);
  assert.equal(flow([{ ...bar(0), tbv: 101 }], 1, 3600), null);
  assert.equal(flow([{ ...bar(0), v: 0, tbv: 0 }], 1, 3600), null);
  assert.equal(flow([bar(0), bar(7200)], 2, 7200), null);
});
test("rank excludes current; gaps reduce coverage; ties use midrank", () => {
  const r = rollingRanks([1, 2, 2, 3], 3);
  assert.equal(r[3].value, 1);
  assert.equal(rollingRanks([1, 2, 3, 2], 3)[3].value, 0.5);
  assert.equal(rollingRanks([1, null, null, 2], 3)[3].value, null);
  assert.equal(
    rollingRanks(Array(90 * 24).fill(1), 365 * 24, 90 * 24).at(-1)!.value,
    null,
  );
  // the reference median comes from the same past-only window
  assert.equal(rollingRanks([1, 2, 3, 4], 3)[3].median, 2);
  assert.equal(rollingRanks([1, null, null, 2], 3)[3].median, null);
});
test("T06 one rule decides when a reading could have been known", () => {
  assert.equal(metricAvailableAt(observation(1, 3600)), 3600 + RULES.delay);
  assert.equal(
    metricAvailableAt({
      ...observation(1, 3600),
      availability: "received",
      availableAt: 9999,
    }),
    9999,
  );
  assert.equal(barAvailableAt(bar(0)), 3600 + RULES.delay);
  assert.equal(
    fundingAvailableAt({
      t: 0,
      rate: 0,
      intervalHours: 8,
      availableAt: 5000,
      availability: "received",
      rawRef: "x",
    }),
    5000,
  );
});
test("T06 causal replay invariant after future appended; no 10:05 observation at 10:00", () => {
  const base: RawInput = {
    metrics: [{ ...observation(4, 36300), metric: "allRatio" }],
    perp: [bar(32400)],
    spot: [],
    funding: [],
  };
  const a = computeFrames(base, 36000, 36900);
  assert.equal(a[0].accounts.all.share, null);
  const extended = {
    ...base,
    metrics: [
      ...base.metrics,
      { ...observation(100, 90000), metric: "allRatio" as const },
    ],
    perp: [...base.perp, bar(90000, 1e9)],
    funding: [
      {
        t: 90000,
        rate: 9,
        intervalHours: 8,
        availableAt: 90900,
        availability: "estimated" as const,
        rawRef: "future",
      },
    ],
  };
  assert.deepEqual(computeFrames(extended, 36000, 36900), a);
});
test("T06 raw future funding estimates excluded and spot cannot serve perpetual price", () => {
  const raw: RawInput = {
    metrics: [],
    perp: [{ ...bar(0), source: "binance-spot" }],
    spot: [],
    funding: [
      {
        t: 7200,
        rate: 0.01,
        intervalHours: 8,
        availableAt: 8100,
        availability: "estimated",
        rawRef: "future",
      },
    ],
  };
  const f = computeFrames(raw, 3600, 4500)[0];
  assert.equal(f.price, null);
  assert.equal(f.funding, null);
  assert.equal(premium(101, 100, 1), 0.010000000000000009);
});
test("T07 S01/S02 mirror, S03/S04 exits, S05/S06 spot-supported, S07/S08 divergence", () => {
  for (const id of ["S01", "S03", "S05", "S07"] as const) {
    const f = frame();
    f.local = id === "S01" || id === "S03" ? "down" : "up";
    f.background = "down";
    build(f);
    if (id === "S01") crowd(f);
    if (id === "S03") {
      f.oi.change24 = -0.1;
      f.oi.rank = rank(0.05);
    }
    if (id === "S05") setFlow(f, 0.5, 0.5);
    if (id === "S07") setFlow(f, 0.5, -0.5);
    assert.ok(classify(f).tags.includes(id), id);
    const opposite = ("S" +
      String(Number(id.slice(1)) + 1).padStart(2, "0")) as typeof id;
    assert.ok(classify(mirror(f)).tags.includes(opposite), opposite);
  }
});
test("T07 S09/S10 trap and S11/S12 reversal candidates remain unconfirmed labels", () => {
  const f = frame();
  build(f);
  crowd(f);
  setFlow(f, 0.5, -0.5);
  assert.ok(classify(f).tags.includes("S09"));
  assert.ok(classify(mirror(f)).tags.includes("S10"));
  const g = frame();
  g.background = "down";
  g.local = "up";
  crowd(g, false);
  g.sweepLow = true;
  g.sweepLowLevel = 98;
  setFlow(g, -0.5, 0.5);
  assert.ok(classify(g).tags.includes("S11"));
  assert.equal(classify(g).confirmedReversal, false);
  assert.ok(classify(mirror(g)).tags.includes("S12"));
});
test("T07 S00/unknown are distinct; 83% longs + strong spot up does not imply bearish", () => {
  const f = frame();
  assert.equal(classify(f).primary, "S00");
  // an unrelated gap never downgrades a state whose own conditions are decided
  const g = frame();
  g.local = "down";
  g.background = "down";
  g.oi.change24 = -0.1;
  g.oi.rank = rank(0.05);
  assert.equal(classify(g).primary, "S03");
  g.funding = null;
  g.missing.push({ feature: "funding", reason: "missing" });
  assert.equal(classify(g).primary, "S03");
  // a gap inside the candidate's own conditions leaves it undecided
  const u = frame();
  u.local = "down";
  u.background = "down";
  crowd(u);
  u.oi.change24 = null;
  u.oi.rank = rank(0.8);
  assert.equal(classify(u).primary, "unknown");
  f.missing = [];
  f.local = "up";
  f.background = "up";
  build(f);
  setFlow(f, 0.5, 0.5);
  assert.equal(classify(f).primary, "S05");
});
test("T07 evidence follows the state conditions, never the sign of a reading", () => {
  // 83% longs and an OI drop are readings, not support for anything on their own
  const f = frame();
  f.oi.change24 = -0.05;
  const rows = evidence(f, classify(f));
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.ruleId.startsWith("reading.")));
  assert.ok(rows.every((r) => r.state === "neutral"));
  // a state that holds gets one row per condition group, plus the mirror's satisfied conditions as counter-evidence
  const g = frame();
  build(g);
  crowd(g);
  setFlow(g, 0.5, -0.5);
  const s = classify(g);
  assert.ok(s.tags.includes("S09"));
  const e = evidence(g, s);
  const own = e.filter((r) => r.ruleId.startsWith("S09."));
  assert.equal(own.length, conditions(g).rules.S09 === true ? 5 : 0);
  assert.ok(own.every((r) => r.state === "support"));
  assert.ok(e.some((r) => r.ruleId.startsWith("S10.") && r.state === "against"));
  assert.ok(e.some((r) => r.ruleId === "reading.allAccountShare" && r.state === "neutral"));
  // an undecided candidate says which condition could not be read
  const u = frame();
  u.local = "down";
  u.background = "down";
  crowd(u);
  u.oi.change24 = null;
  u.oi.rank = rank(0.8);
  const eu = evidence(u, classify(u));
  assert.ok(eu.some((r) => r.state === "unknown"));
});
test("T07 the six reversal observations carry a direction and are never a progress bar", () => {
  const f = frame();
  const items = reversalWatch(f, 1);
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((i) => i.id),
    ["crowd", "oi", "funding", "response", "spot", "breakout"],
  );
  assert.ok(items.every((i) => ["support", "against", "unknown", "notApplicable"].includes(i.side)));
  assert.ok(items.every((i) => !/%/.test(i.label)));
  assert.equal(reversalWatch(f, -1).length, 6);
});
test("T07 a candidate is confirmed by two closes beyond the 24h extreme with spot not reversed", () => {
  const base = frame();
  base.background = "down";
  base.local = "up";
  crowd(base, false);
  base.sweepLow = true;
  base.sweepLowLevel = 90;
  setFlow(base, -0.5, 0.5);
  assert.ok(classify(base).tags.includes("S11"));
  assert.equal(classify(base).confirmedReversal, false);
  const neutral = structuredClone(base);
  neutral.spotFlow = { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 };
  neutral.spotRank = rank(0.5);
  neutral.breakUp = true;
  // spot no longer strongly buying, but not reversed either: the candidate survives and can be confirmed
  const confirmed = stateTimeline([base, neutral])[1];
  assert.equal(confirmed.confirmedReversal, true);
  assert.equal(confirmed.primary, "S11");
  // one close is not enough
  const single = structuredClone(neutral);
  single.breakUp = false;
  assert.equal(stateTimeline([base, single])[1].confirmedReversal, false);
  // spot strongly selling is a reversal of the order flow: no confirmation
  const reversed = structuredClone(base);
  setFlow(reversed, -0.5, -0.5);
  reversed.breakUp = true;
  assert.equal(stateTimeline([base, reversed])[1].confirmedReversal, false);
  // a close below the candidate's sweep low voids it, and a later breakout no longer confirms
  const broken = structuredClone(base);
  broken.price = 89;
  broken.spotFlow = { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 };
  broken.spotRank = rank(0.5);
  assert.equal(stateTimeline([base, broken, neutral])[2].confirmedReversal, false);
  assert.equal(CONFIRM.bars, 2);
});
test("T08 high longs + OI collapse means exit; never labels confirmed liquidations", () => {
  const f = frame();
  crowd(f);
  f.local = "down";
  f.background = "down";
  f.oi.change24 = -0.1;
  f.oi.rank = rank(0.01);
  const s = classify(f);
  assert.equal(s.primary, "S03");
  assert.equal(s.tags.includes("S01"), false);
  assert.equal(JSON.stringify(s).includes("观测到多头强平"), false);
});
test("T09 reordered metrics header, empty/bad fields, preserved timestamp and symbol", () => {
  const csv =
    "symbol,create_time,count_long_short_ratio,sum_open_interest\nBTCUSDT,2026-01-01 10:05:00,4.88,100000\nETHUSDT,2026-01-01 10:10:00,4,2\nBTCUSDT,bad,4,2\nBTCUSDT,2026-01-01 10:20:00,,bad";
  const p = parsePerpMetrics(csv, "hash");
  assert.equal(p.rows.length, 2);
  assert.equal(p.rows[0].t % 3600, 300);
  assert.ok(p.rejected.allRatio);
  assert.throws(() => parsePerpMetrics("x,y\n1,2", "hash"));
});
test("T09 microsecond spot archives, header klines, true funding interval", () => {
  const csv = "1785542400000000,100,101,99,100,100,0,0,0,42,0,0";
  assert.equal(parsePmiBars(csv, "binance-spot", "hash")[0].t, 1785542400);
  const f = parsePmiFunding(
    "calc_time,funding_interval_hours,last_funding_rate\n1785542400001,4,0.00008",
    "hash",
  )[0];
  assert.equal(f.intervalHours, 4);
  assert.equal(f.t, 1785542400);
});
test("T09 archive wins an hour that has both sources; REST only fills the hours it lacks", () => {
  const t = 1_700_000_400;
  storeMetrics([
    { ...observation(100, t), metric: "oi", origin: "archive" },
    {
      ...observation(999, t),
      metric: "oi",
      origin: "rest",
      availability: "received",
      availableAt: t + 60,
    },
  ]);
  const both = readRaw(t - 3600, t + 3600, true).metrics.filter(
    (r) => r.metric === "oi",
  );
  assert.equal(both.length, 1);
  assert.equal(both[0].origin, "archive");
  assert.equal(both[0].value, 100);
  storeMetrics([
    {
      ...observation(7, t + 3600),
      metric: "oi",
      origin: "rest",
      availability: "received",
      availableAt: t + 3660,
    },
  ]);
  const gap = readRaw(t - 3600, t + 7200, true).metrics.filter(
    (r) => r.metric === "oi" && r.t === t + 3600,
  );
  assert.equal(gap.length, 1);
  assert.equal(gap[0].origin, "rest");
  // both rows stay in the database
  assert.equal(
    (
      getDb()
        .prepare(
          "SELECT COUNT(*) n FROM pmi_metrics WHERE metric='oi' AND observed_at=?",
        )
        .get(t) as { n: number }
    ).n,
    2,
  );
});
test("T09 append-only migration upgrades v14; idempotent imports retain corrections", () => {
  const d = new Database(":memory:");
  migrate(d, 14);
  d.prepare(
    "INSERT INTO open_interest VALUES ('BTC','binance-futures',1,100,10000)",
  ).run();
  migrate(d);
  migrate(d);
  assert.equal(d.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  assert.equal(
    (d.prepare("SELECT COUNT(*) n FROM open_interest").get() as { n: number })
      .n,
    1,
  );
  d.close();
  assert.equal(storeMetrics([observation(1)]), 1);
  assert.equal(storeMetrics([observation(1)]), 0);
  const revisions = () =>
    (
      getDb().prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as {
        n: number;
      }
    ).n;
  const before = revisions();
  storeMetrics([observation(2)]);
  assert.equal(revisions(), before + 1);
  assert.equal(storeBars([bar(0)]), 1);
  assert.equal(
    storeFunding([
      {
        t: 0,
        rate: 0,
        intervalHours: 8,
        availableAt: 900,
        availability: "estimated",
        rawRef: "test",
      },
    ]),
    1,
  );
});
test("T09 SQLite backup/restore retains data and latest compatible schema", async () => {
  const backup = path.join(process.env.DATA_DIR!, "backup.db");
  await getDb().backup(backup);
  const d = new Database(backup, { readonly: true });
  assert.equal(d.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  assert.equal(
    (
      d
        .prepare(
          "SELECT COUNT(*) n FROM pmi_metrics WHERE observed_at=86400 AND metric='oi'",
        )
        .get() as { n: number }
    ).n,
    1,
  );
  d.close();
});
test("T10 recursive pure-engine import allowlist uses TS AST including re-exports", () => {
  const root = path.resolve("src/lib/pmi");
  const allowed = new Set([
    "types.ts",
    "rules.ts",
    "math.ts",
    "features.ts",
    "regime.ts",
    "state.ts",
    "evidence.ts",
    "research.ts",
    "v2.ts",
  ]);
  const visited = new Set<string>();
  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    assert.ok(allowed.has(path.basename(file)));
    const ast = ts.createSourceFile(
      file,
      fs.readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function inspect(n: ts.Node) {
      if (
        (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
        n.moduleSpecifier &&
        ts.isStringLiteral(n.moduleSpecifier)
      ) {
        const target = path.resolve(path.dirname(file), n.moduleSpecifier.text);
        assert.equal(path.dirname(target), root);
        visit(target);
      }
      if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword
      )
        assert.fail("dynamic imports forbidden in pure engine");
      ts.forEachChild(n, inspect);
    }
    inspect(ast);
  }
  for (const file of allowed) visit(path.join(root, file));
});
test("T10 display-only parameters are never read by the engine", () => {
  for (const file of [
    "math.ts",
    "features.ts",
    "regime.ts",
    "state.ts",
    "evidence.ts",
    "research.ts",
  ]) {
    const text = fs.readFileSync(path.join("src/lib/pmi", file), "utf8");
    assert.equal(text.includes("DISPLAY"), false, file);
    assert.equal(
      /tiny(OiChange|ShareChangePP|Imbalance|FundingF8)/.test(text),
      false,
      file,
    );
  }
});
test("T11 next executable bar, funding and cost, high/low MAE/MFE", () => {
  const bars = new Map(
    Array.from({ length: 30 }, (_, i) => [i * 3600, bar(i * 3600, 100 + i)]),
  );
  const funding = Array.from({ length: 5 }, (_, i) => ({
    t: i * 8 * 3600,
    rate: 0.001,
    intervalHours: 8,
    availableAt: i * 8 * 3600 + 900,
    availability: "estimated" as const,
    rawRef: "fixture",
  }));
  const t = evaluateTrade(bars, funding, 900, 8, 1)!;
  assert.equal(t.entry, 3600);
  assert.equal(t.exit, 9 * 3600);
  assert.ok(t.funding! > 0);
  assert.ok(t.net! < t.gross - 0.0015);
  assert.ok(t.mae < 0 && t.mfe > 0);
  assert.equal(evaluateTrade(bars, [], 900, 8, 1)!.net, null);
  bars.delete(7200);
  assert.equal(evaluateTrade(bars, funding, 900, 8, 1), null);
});
test("T11 OHLC dual hits conservative, FDR, small samples and purging", () => {
  assert.equal(
    firstTouch({ ...bar(0), h: 120, l: 80 }, 100, 90, 110, 1).conservative,
    -0.09999999999999998,
  );
  assert.deepEqual(bhAdjust([0.01, 0.04, null, 0.03]), [
    0.03,
    0.04,
    null,
    0.04,
  ]);
  assert.equal(interval([1, 2, 3]), null);
  assert.equal(splitAt(Date.parse("2025-12-02T00:00:00Z") / 1000), "purged");
});
test("T11 continuous states do not count every hour and reentry requires exit", () => {
  const frames = Array.from({ length: 20 }, (_, i) => ({
    ...frame(),
    asOf: i * 3600 + 900,
  }));
  assert.equal(selectEvents(frames, () => true, 4).length, 1);
  const states = stateTimeline(frames);
  states[0].tags = ["S03"];
  states[1].tags = ["S03"];
  states[3].tags = ["S03"];
  states[8].tags = ["S03"];
  const events = stateEvents(frames, states).filter((e) => e.type === "enter");
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((e) => e.eligible),
    [true, false, true],
  );
});
test("T12 page copy never states a win rate, a probability or a bottom call", () => {
  const banned = [
    "胜率",
    "概率",
    "必跌",
    "必涨",
    "见底",
    "抄底",
    "底部确认",
    "顶部确认",
    "预测成功率",
    "筑底进度",
  ];
  const negation = ["不", "非", "未", "别", "勿", "无法", "不能", "不得", "不代表"];
  for (const file of [
    "src/components/perp/PerpView.tsx",
    "src/components/perp/LinkedChart.tsx",
    "src/lib/pmi/evidence.ts",
    "src/lib/pmi/rules.ts",
    "src/lib/pmi/state.ts",
    "src/lib/pmi/display.ts",
    "src/lib/pmi/v2.ts",
    "src/components/perp/PmiBrief.tsx",
  ]) {
    const text = fs.readFileSync(file, "utf8");
    for (const word of banned) {
      for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + word.length)) {
        const before = text.slice(Math.max(0, i - 6), i);
        assert.ok(
          negation.some((n) => before.includes(n)),
          `${file}：「${word}」前 6 个字内没有否定词 —— ${text.slice(Math.max(0, i - 14), i + word.length + 8)}`,
        );
      }
    }
  }
});
test("T13 the PMI migrations leave every older table's structure and rows alone", () => {
  const d = new Database(":memory:");
  migrate(d, 14);
  const before = d
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as { name: string; sql: string }[];
  d.prepare(
    "INSERT INTO open_interest VALUES ('BTC','binance-futures',1,100,10000)",
  ).run();
  d.prepare(
    "INSERT INTO candles (coin,tf,source,t,o,h,l,c,v) VALUES ('BTC','1h','binance-futures',1,1,2,0.5,1,10)",
  ).run();
  // 只看 PMI 的三个迁移（15–17）；之后的迁移由各自的测试检查
  migrate(d, 17);
  const after = d
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as { name: string; sql: string }[];
  for (const row of before)
    assert.deepEqual(after.find((x) => x.name === row.name), row, row.name);
  assert.equal(
    (d.prepare("SELECT COUNT(*) n FROM open_interest").get() as { n: number }).n,
    1,
  );
  assert.equal(
    (d.prepare("SELECT COUNT(*) n FROM candles").get() as { n: number }).n,
    1,
  );
  const old = new Set(before.map((r) => r.name));
  assert.deepEqual(
    after.filter((r) => !old.has(r.name)).map((r) => r.name).sort(),
    [
      "pmi_bars",
      "pmi_events",
      "pmi_funding",
      "pmi_live_decisions",
      "pmi_locks",
      "pmi_metrics",
      "pmi_reports",
      "pmi_revisions",
      "pmi_states",
      "pmi_states_replay",
      "pmi_sync_state",
    ],
  );
  d.close();
});
test("T14 API allowlist, future/milliseconds/infinite time, bounded windows", () => {
  for (const q of [
    "coin=ETH",
    "coin=BTCUSDT",
    "tf=15m",
    "days=365",
    "limit=100000",
    "asOf=Infinity",
    "asOf=9999999999999",
    "asOf=0",
  ])
    assert.throws(() => parseQuery(new URLSearchParams(q)));
  assert.equal(
    parseQuery(new URLSearchParams("coin=BTC&tf=1h&days=90")).days,
    90,
  );
});
test("T14 persistent lease excludes competing processes and expires safely", () => {
  assert.equal(acquireLease("a", 1000), true);
  assert.equal(acquireLease("b", 1001), false);
  assert.equal(acquireLease("b", 1181), true);
});

test("T06 appending the FIRST future metric cannot change earlier missing reason/hash", () => {
  const empty: RawInput = { metrics: [], perp: [], spot: [], funding: [] };
  const a = computeFrames(empty, 3600, 4500);
  assert.deepEqual(
    computeFrames(
      { ...empty, metrics: [{ ...observation(4, 7200), metric: "allRatio" }] },
      3600,
      4500,
    ),
    a,
  );
});

test("T06 freshness is measured at decision availability, not sampled hour", () => {
  const raw: RawInput = {
    metrics: [{ ...observation(4, 3600), metric: "allRatio" }],
    perp: [],
    spot: [],
    funding: [],
  };
  assert.ok(computeFrames(raw, 3600, 4500)[0].accounts.all.share);
  assert.equal(
    computeFrames(raw, 3600, 7200, 3600)[0].accounts.all.share,
    null,
  );
});

test("T14 outcome requires explicit historical opt-in and cache revision increments", () => {
  assert.equal(
    parseQuery(new URLSearchParams("asOf=1700000000")).outcome,
    false,
  );
  assert.equal(
    parseQuery(new URLSearchParams("asOf=1700000000&outcome=1")).outcome,
    true,
  );
  assert.throws(() => parseQuery(new URLSearchParams("outcome=1")));
  assert.throws(() =>
    parseQuery(new URLSearchParams("asOf=1700000000&outcome=yes")),
  );
  const before = (
    getDb()
      .prepare("SELECT detail FROM pmi_sync_state WHERE key='data:revision'")
      .get() as { detail: string }
  ).detail;
  storeMetrics([observation(3, 999000)]);
  const after = (
    getDb()
      .prepare("SELECT detail FROM pmi_sync_state WHERE key='data:revision'")
      .get() as { detail: string }
  ).detail;
  assert.equal(Number(after), Number(before) + 1);
});

test("T06 replay cannot read a research report published after asOf", () => {
  getDb()
    .prepare("INSERT OR REPLACE INTO pmi_reports VALUES (?,?,?)")
    .run(RULES.researchVersion, 10000, JSON.stringify({ rows: [{ future: true }] }));
  assert.deepEqual(researchReport(9999).rows, []);
  assert.equal(researchReport(10000).rows.length, 1);
});

test("T14 gap detection lists the 15-minute slots no row covers", () => {
  const t = 1_800_000_000;
  storeMetrics([{ ...observation(5, t), metric: "allRatio" }]);
  const gaps = missingSlots("allRatio", t - 3600, t + 3600);
  assert.equal(gaps.length, 8);
  assert.equal(gaps.includes(t), false);
  assert.equal(missingSlots("oi", t - 3600, t + 3600).length, 9);
});

test("T10 importing a research report is idempotent and refuses a report without a time", () => {
  const file = path.join(process.env.DATA_DIR!, "report.json");
  const body = {
    id: "pmi-study-1.1.0",
    createdAt: 1_700_000_000,
    verdict: "无可证明优势",
    dataVersion: "pmi-archive-2026-12-02",
    coverageEnd: "2026-12-02",
    rows: [{ id: "share-0.8", n: 0 }],
  };
  fs.writeFileSync(file, JSON.stringify(body));
  const first = importReport(file);
  assert.equal(first.id, "pmi-study-1.1.0");
  assert.equal(first.rows, 1);
  assert.equal(first.dataVersion, "pmi-archive-2026-12-02");
  importReport(file);
  assert.equal(
    (
      getDb()
        .prepare("SELECT COUNT(*) n FROM pmi_reports WHERE id=?")
        .get("pmi-study-1.1.0") as { n: number }
    ).n,
    1,
  );
  fs.writeFileSync(file, JSON.stringify({ ...body, createdAt: undefined }));
  assert.throws(() => importReport(file));
});

test("T14 hourly states are computed once, stored, and read back without recomputing", () => {
  const now = 1_700_000_000;
  // the job runs two minutes after the decision time: on time, so it is also the live decision
  const first = computeAndStoreStates(now, pointOf(now) + 120);
  assert.ok(first.frames > 11000);
  assert.ok(first.stored > 2200 && first.stored < 2300);
  assert.equal(first.written, first.stored);
  assert.equal(first.live, true);
  const stored = readState(now);
  assert.ok(stored);
  assert.equal(stored.frame.asOf, pointOf(now));
  assert.equal(stored.inputHash, inputHash(stored.frame));
  // the same input recomputed writes nothing, and the live decision is not written twice
  const again = computeAndStoreStates(now, pointOf(now) + 240);
  assert.equal(again.written, 0);
  assert.equal(again.live, false);
  // the event log reads the table instead of running the engine
  assert.equal(recordLatestEvent(now), true);
  assert.equal(recordLatestEvent(now), false);
  assert.equal(stateJobDue(now), false);
  assert.equal(stateJobDue(now + 3600), true);
});

test("T14 the dashboard carries six observations per side and a live price that stays out of the state", async () => {
  const body = dashboard(1_700_000_000);
  assert.notEqual(body.status, "computing");
  if (body.status === "computing") return;
  assert.equal(body.realtime.price, null);
  assert.equal(body.reversal.long.length, 6);
  assert.equal(body.reversal.short.length, 6);
  assert.ok(body.evidence.length > 0);
  assert.equal(body.engine.from, "table");
  const live = await realtimePrice(true);
  assert.equal(live.price, null);
  assert.match(live.reason ?? "", /回放/);
});

function rawStateFixture(id: 'S01'|'S03'|'S05'|'S07'|'S09'|'S11'):RawInput {
 const count=92*24, end=count*3600;
 const raw:RawInput={perp:[],spot:[],metrics:[],funding:[]};
 const up=id==='S05'||id==='S07';
 const close=(i:number)=>{
   const drift=(up?1:-1)*.001*Math.max(0,i-(count-168));
   return 50000*Math.exp(.001*Math.sin(i*2)+drift);
 };
 for(let i=0;i<count;i++){
   let c=close(i);if(id==='S09'&&i>=count-4)c=close(count-5);
   const b=bar(i*3600,c);b.tbv=50+10*Math.sin(i*.7);
   const spot={...b,source:'binance-spot' as const};
   if(i>=count-4){
     b.tbv=['S05','S07','S09'].includes(id)?90:50;
     spot.tbv=['S05','S11'].includes(id)?90:['S07','S09'].includes(id)?10:50;
   }
   raw.perp.push(b);raw.spot.push(spot);
 }
 if(id==='S11')raw.perp.at(-1)!.l=Math.min(...raw.perp.slice(-169,-1).map(b=>b.l))*.98;
 for(let i=0;i<=count;i++){
  const t=i*3600,long=['S01','S09'].includes(id),ratio=long&&i>=count-4?6:1+.1*Math.sin(i*.3);
  const change=Math.max(0,(i-(count-24))/24)*(['S03','S11'].includes(id)?-.1:.1);
  for(const [metric,value] of [['allRatio',ratio],['topAccountRatio',1.2],['topPositionRatio',1.1],['oi',100000*(1+.001*Math.sin(i*.7)+change)]] as const)
   raw.metrics.push({...observation(value,t),metric});
 }
 assert.equal(raw.metrics.at(-1)!.availableAt,end+900);return raw;
}
test('T07 complete raw-history fixtures produce all twelve symmetric state candidates',()=>{
 for(const id of ['S01','S03','S05','S07','S09','S11'] as const){
  const raw=rawStateFixture(id),end=92*24*3600+900;
  const f=computeFrames(raw,0,end).at(-1)!;assert.ok(classify(f).tags.includes(id),`${id}: ${JSON.stringify({missing:f.missing,state:classify(f),z4:f.z4})}`);
  const mirrored:RawInput={funding:[],metrics:raw.metrics.map(r=>r.metric.includes('Ratio')?{...r,value:1/r.value}:r),perp:[],spot:[]};
  for(const key of ['perp','spot'] as const)mirrored[key]=raw[key].map(b=>({...b,o:1e10/b.o,h:1e10/b.l,l:1e10/b.h,c:1e10/b.c,tbv:b.tbv==null?null:b.v-b.tbv}));
  const other=('S'+String(Number(id.slice(1))+1).padStart(2,'0')) as 'S02'|'S04'|'S06'|'S08'|'S10'|'S12';
  const g=computeFrames(mirrored,0,end).at(-1)!;assert.ok(classify(g).tags.includes(other),`${other}: ${JSON.stringify({missing:g.missing,state:classify(g),z4:g.z4})}`);
 }
});

test("T14 bars-only and funding-only reads match the raw bundle", () => {
  const to = 1_700_000_000,
    from = to - 40 * 86400;
  storeBars([
    bar(from - 32 * 86400 + 3600, 90),
    { ...bar(to - 3600, 110), source: "binance-spot" },
  ]);
  storeFunding([
    {
      t: to - 3600,
      rate: 0.0001,
      intervalHours: 8,
      availableAt: to,
      availability: "estimated",
      rawRef: "fixture",
    },
  ]);
  const raw = readRaw(from, to);
  assert.deepEqual(readBars("binance-futures", from, to), raw.perp);
  assert.deepEqual(readBars("binance-spot", from, to), raw.spot);
  assert.deepEqual(readFunding(from, to), raw.funding);
  assert.ok(
    raw.perp.length > 0 && raw.spot.length > 0 && raw.funding.length > 0,
  );
});
test("T15 an archive bar replaces a REST bar that arrived first", () => {
  const d = getDb(),
    t = Math.floor(1_650_000_000 / 3600) * 3600,
    revisions = () =>
      (
        d.prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as { n: number }
      ).n;
  const rest: Bar = {
    ...bar(t),
    availableAt: t + 10_800,
    availability: "received",
    rawRef: "rest:klines",
  };
  assert.equal(storeBars([rest]), 1);
  // The hour closed at t+3600 and the frame is decided 15 minutes later; a bar that only arrived at
  // t+10800 cannot be used there, so that frame has no confirmed close.
  const priceAt = () =>
    computeFrames(
      {
        metrics: [],
        funding: [],
        perp: readBars("binance-futures", t, t + 4500),
        spot: [],
      },
      t,
      t + 4500,
    ).at(-1)!.price;
  assert.equal(priceAt(), null);
  const before = revisions();
  const archive: Bar = { ...bar(t), rawRef: "archive:hash" };
  assert.equal(storeBars([archive]), 1);
  const row = d
    .prepare(
      "SELECT c,availability,available_at,raw_ref FROM pmi_bars WHERE source='binance-futures' AND t=?",
    )
    .get(t) as {
    c: number;
    availability: string;
    available_at: number;
    raw_ref: string;
  };
  assert.equal(row.availability, "estimated");
  assert.equal(row.available_at, t + 4500);
  assert.ok(row.raw_ref.includes("rest:klines"));
  assert.ok(row.raw_ref.includes("archive:hash"));
  assert.equal(priceAt(), 100);
  // the same archive row again changes nothing
  assert.equal(storeBars([archive]), 0);
  assert.equal(revisions(), before);
  // a REST row never replaces an archive row, but the disagreement stays visible
  assert.equal(
    storeBars([
      { ...rest, o: 999, h: 1009, l: 989, c: 999, rawRef: "rest:klines" },
    ]),
    0,
  );
  assert.equal(
    (
      d
        .prepare(
          "SELECT c FROM pmi_bars WHERE source='binance-futures' AND t=?",
        )
        .get(t) as { c: number }
    ).c,
    100,
  );
  assert.equal(revisions(), before + 1);
});

// ---- 2026-12-09 review fixes (P0): causality, live log, request path ----

test("F01 a REST row is known only after its response is received and parsed", async () => {
  const t = Math.floor(1_900_000_000 / 900) * 900;
  let resolved = false;
  const get = async () => {
    await new Promise((r) => setTimeout(r, 5));
    resolved = true;
    return [
      { symbol: "BTCUSDT", timestamp: t * 1000, longShortRatio: "1.5", longAccount: "0.6", shortAccount: "0.4" },
    ];
  };
  const got = await fetchMetric(get, "globalLongShortAccountRatio", "allRatio", "limit=1", () => {
    // the clock may only be read after the response is in
    assert.equal(resolved, true);
    return t + 1000;
  });
  assert.equal(got.rows.length, 1);
  assert.equal(got.rows[0].availableAt, t + 1000);
  // received 100 s after the decision time t+900: that decision cannot use it
  const frames = computeFrames({ metrics: got.rows, perp: [], spot: [], funding: [] }, t, t + 900);
  assert.equal(frames.at(-1)!.accounts.all.share, null);
  // a sample whose timestamp is after the receipt time is rejected, not stored
  const early = await fetchMetric(get, "globalLongShortAccountRatio", "allRatio", "limit=1", () => t - 1);
  assert.equal(early.rows.length, 0);
  assert.equal(early.rejected, 1);
});

test("F02 the hourly read keeps an earlier REST row when the newest one arrived after the decision", () => {
  const T = 527_779 * 3600;
  const rest = (t: number, received: number, value: number): Observation => ({
    ...observation(value, t),
    metric: "allRatio",
    availableAt: received,
    origin: "rest",
    availability: "received",
    rawRef: "rest",
  });
  // T-900 arrived on time, T arrived 20 minutes after the T+900 decision
  storeMetrics([rest(T - 900, T - 800, 1.5), rest(T, T + 2100, 3)]);
  const at = (raw: RawInput) => computeFrames(raw, T, T + 900).at(-1)!.accounts.all;
  const a = at(readRaw(T - 7200, T + 900, true));
  assert.equal(a.at, T - 900);
  assert.equal(a.origin, "rest");
  assert.equal(a.share?.ratio, 1.5);
  // an archive row in the same slot wins over the REST row, and stays available for this decision
  storeMetrics([{ ...observation(2, T), metric: "allRatio" }]);
  const b = at(readRaw(T - 7200, T + 900, true));
  assert.equal(b.at, T);
  assert.equal(b.origin, "archive");
  assert.equal(b.share?.ratio, 2);
  // an archive row early in the hour does not hide a fresher REST row after it
  const U = T + 7200;
  storeMetrics([
    { ...observation(2, U - 2700), metric: "allRatio" },
    rest(U, U + 300, 4),
  ]);
  const c = computeFrames(readRaw(U - 7200, U + 900, true), U, U + 900).at(-1)!.accounts.all;
  assert.equal(c.at, U);
  assert.equal(c.share?.ratio, 4);
});

test("F03 the live decision is append-only and a late or revised recompute never rewrites it", () => {
  const d = getDb();
  const now = 1_700_000_000 + 3 * 3600,
    point = pointOf(now);
  // a catch-up run two hours late is a recompute, not a live decision
  const late = computeAndStoreStates(now, point + 7200);
  assert.equal(late.live, false);
  assert.equal(readLive(now), null);
  const later = 1_700_000_000 + 4 * 3600;
  const onTime = computeAndStoreStates(later, pointOf(later) + 60);
  assert.equal(onTime.live, true);
  const live = readLive(later)!;
  assert.equal(live.asOf, pointOf(later));
  assert.throws(
    () => d.prepare("UPDATE pmi_live_decisions SET state='{}' WHERE as_of=?").run(live.asOf),
    /append-only/,
  );
  // a correction to an input of that hour arrives later; the revised view changes, the live record does not
  const changed = readState(later)!;
  d.prepare("UPDATE pmi_states SET state_hash='x', state='{}' WHERE version=? AND as_of=?").run(
    ENGINE_VERSION,
    live.asOf,
  );
  const rerun = computeAndStoreStates(later, pointOf(later) + 900);
  assert.ok(rerun.written >= 1, "a changed state is rewritten even when the frame hash is the same");
  assert.deepEqual(readState(later)!.state, changed.state);
  assert.deepEqual(readLive(later), live);
});

test("F04 a request never runs the engine: stored, lagging, replay or computing", () => {
  const d = getDb();
  // inside the stored window a recorded correction no longer blanks the table: rows are served, labelled
  d.prepare("INSERT INTO pmi_revisions(kind,key,old_data,new_data,received_at) VALUES ('test','f04','{}','{}',?)").run(
    Math.floor(Date.now() / 1000) + 10,
  );
  const stored = readState(1_700_000_000);
  assert.ok(stored);
  assert.equal(stored.pendingRevision, true);
  const body = dashboard(1_700_000_000);
  assert.notEqual(body.status, "computing");
  if (body.status !== "computing") assert.equal(body.engine.pendingRevision, true);
  // a point far older than the window with nothing stored: no computation in the request
  const old = 1_600_000_000;
  const t0 = Date.now();
  const pendingBody = dashboard(old);
  assert.equal(pendingBody.status, "computing");
  if (pendingBody.status === "computing") assert.equal(pendingBody.replay, "disabled");
  const pendingSeries = series(old, 7, 168);
  assert.equal(pendingSeries.status, "computing");
  assert.ok(Date.now() - t0 < 1000, "no 460-day computation on the request path");
  // the child stores the replay; the request then reads it
  assert.equal(computeAndStoreReplay(1_700_000_000 - 2 * 3600), true);
  const replay = readReplay(1_700_000_000 - 2 * 3600)!;
  assert.equal(replay.asOf, pointOf(1_700_000_000 - 2 * 3600));
  assert.ok(replay.series.length > 2000 && replay.series.length <= 90 * 24);
});

// ---- 2026-12-09 review fixes (P1): candidate lifecycle, research grouping, wording ----

/** A frame on which the S11 (lower) candidate condition holds, at hour `h`. */
function lowerCandidate(h: number) {
  const f = frame();
  f.asOf = 100900 + h * 3600;
  f.confirmedAt = f.asOf - 900;
  f.background = "down";
  f.local = "up";
  crowd(f, false);
  f.sweepLow = true;
  f.sweepLowLevel = 90;
  setFlow(f, -0.5, 0.5);
  return f;
}
/** The same hour with the candidate condition gone and nothing else happening. */
function quiet(h: number) {
  const f = lowerCandidate(h);
  f.spotFlow = { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 };
  f.spotRank = rank(0.5);
  return f;
}

test("F05 a reversal candidate is one event: id, expiry, confirmed once, re-armed only after it was absent", () => {
  assert.ok(classify(lowerCandidate(0)).tags.includes("S11"));
  assert.equal(classify(quiet(0)).tags.includes("S11"), false);
  // created with an id and an expiry
  const [first] = stateTimeline([lowerCandidate(0)]);
  const c = first.candidates!.lower!;
  assert.equal(c.id, `S11@${100900}`);
  assert.equal(c.status, "active");
  assert.equal(c.expiresAt, c.createdAt + CONFIRM.ttlHours * 3600);
  assert.equal(c.level, 90);
  // confirmed once: a breakout that keeps holding does not confirm again every hour
  const turn = (h: number) => Object.assign(quiet(h), { breakUp: true });
  const run = stateTimeline([lowerCandidate(0), turn(1), turn(2), turn(3)]);
  assert.deepEqual(run.map((s) => s.confirmedReversal), [false, true, false, false]);
  assert.equal(run[1].candidates!.lower!.status, "confirmed");
  assert.equal(run[1].candidates!.lower!.confirmedAt, run[1].candidates!.lower!.endedAt);
  assert.equal(run[2].candidates!.lower, null);
  // a candidate left alone expires; a breakout after its expiry confirms nothing
  const hours = CONFIRM.ttlHours;
  const idle = [lowerCandidate(0), ...Array.from({ length: hours }, (_, i) => quiet(i + 1)), turn(hours + 1)];
  const expired = stateTimeline(idle);
  assert.equal(expired[hours].candidates!.lower!.status, "expired");
  assert.equal(expired.at(-1)!.confirmedReversal, false);
  // after a candidate ends, the condition must be absent for rearmHours before a new one opens
  const rearm = (gap: number) =>
    stateTimeline([
      lowerCandidate(0),
      turn(1),
      ...Array.from({ length: gap }, (_, i) => quiet(i + 2)),
      lowerCandidate(gap + 2),
    ]).at(-1)!.candidates!.lower;
  assert.equal(rearm(CONFIRM.rearmHours - 2), null);
  assert.equal(rearm(CONFIRM.rearmHours)?.status, "active");
  // the upper side mirrors it
  const up = stateTimeline([mirror(lowerCandidate(0)), Object.assign(mirror(quiet(1)), { breakDown: true })]);
  assert.equal(up[0].candidates!.upper!.id, `S12@${100900}`);
  assert.equal(up[1].confirmedReversal, true);
  assert.equal(up[1].primary, "S12");
});

test("F06 PMI-05 groups the short side on short crowding and leaves a missing reading out", () => {
  const n = 30;
  const make = (long: number | null) => {
    const frames = Array.from({ length: n }, (_, i) => {
      const f = frame();
      f.asOf = 100900 + i * 3600;
      f.local = "up";
      f.oi.change24 = -0.05;
      f.oi.rank = rank(0.2);
      f.funding = {
        t: f.asOf - 900,
        rate: 0.0001 * (i + 1),
        intervalHours: 8,
        availableAt: f.asOf,
        availability: "estimated",
        rawRef: "fixture",
        f8: 0.0001 * (i + 1),
        rank: rank(0.5),
      } as Frame["funding"];
      f.accounts.all.share = long == null ? null : shares(long / (1 - long));
      return f;
    });
    const states = frames.map((f) => classify(f));
    const byId = Object.fromEntries(
      trials(frames, states)
        .filter((t) => t.family === "PMI-05" && t.direction === -1)
        .map((t) => [t.id, frames.filter((f, i) => t.active(f, i)).length]),
    );
    return byId;
  };
  // 85% shorts: crowded on the short side
  assert.deepEqual(make(0.15), { "exit--1-true": n - 24, "exit--1-false": 0 });
  // 85% longs is not short crowding
  assert.deepEqual(make(0.85), { "exit--1-true": 0, "exit--1-false": n - 24 });
  // no account reading belongs to neither group
  assert.deepEqual(make(null), { "exit--1-true": 0, "exit--1-false": 0 });
});

test("F07 an OI change is described in the reversal watch but never counted for or against a turn", () => {
  for (const change of [-0.2, -0.01, 0.01, 0.2]) {
    const f = frame();
    f.oi.change24 = change;
    f.oi.rank = rank(change < -0.1 ? 0.02 : change > 0.1 ? 0.98 : 0.5);
    for (const dir of [1, -1] as const) {
      const oi = reversalWatch(f, dir).find((x) => x.id === "oi")!;
      assert.equal(oi.side, "notApplicable");
      assert.match(oi.detail, /不说明/);
    }
  }
});

test("F08 a historical rank names the window it actually had", () => {
  assert.equal(rankWindow({ ...rank(0.5), spanHours: 365 * 24 }, 365), "过去 365 天");
  assert.equal(rankWindow({ ...rank(0.5), spanHours: 120 * 24 }, 365), "已有的 120 天（不足 365 天）");
  assert.doesNotMatch(PLAIN_RANK, /^和过去 365 天/);
});

test("F09 a request reads the stored coverage summary and never scans the metrics table", () => {
  getDb().prepare("DELETE FROM pmi_sync_state WHERE key='data:health'").run();
  assert.equal(dataHealth(), null);
  const fresh = refreshDataHealth();
  assert.ok(fresh.metrics.length > 0);
  assert.deepEqual(dataHealth(), fresh);
  // the page carries whatever was stored, without scanning
  storeMetrics([{ ...observation(7, 1_950_000_000), metric: "allRatio" }]);
  assert.deepEqual(dataHealth(), fresh);
});

test("F10 the live price makes one outbound request per 20 seconds, failures included", async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 5));
    return new Response("", { status: 451 });
  }) as typeof fetch;
  try {
    const all = await Promise.all(Array.from({ length: 10 }, () => realtimePrice(false)));
    assert.equal(calls, 1);
    assert.ok(all.every((x) => x.price == null && /451/.test(x.reason ?? "")));
    await realtimePrice(false);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = real;
  }
});

test("F11 the stored chart points are exactly the points of the stored frames", () => {
  const to = pointOf(1_700_000_000 + 4 * 3600),
    from = to - 90 * 86400;
  const full = readStates(from, to);
  assert.ok(full.length > 2000);
  assert.deepEqual(readPoints(from, to), full.map((r) => seriesPoint(r.frame, r.state)));
});

// ---- V2 (pmi-v2-1.0.0): families and dimensions ----

/** n consecutive hourly frames; `edit` shapes hour i. */
function hours(n: number, edit: (f: Frame, i: number) => void = () => {}) {
  return Array.from({ length: n }, (_, i) => {
    const f = frame();
    f.asOf = 100900 + i * 3600;
    f.confirmedAt = f.asOf - 900;
    edit(f, i);
    return f;
  });
}
const longAt = (f: Frame, long: number) => (f.accounts.all.share = shares(long / (1 - long)));

test("V01 V2 points are causal: appending hours never changes earlier ones", () => {
  const make = (n: number) =>
    hours(n, (f, i) => {
      longAt(f, 0.6 + 0.2 * Math.sin(i / 50));
      f.z4 = Math.sin(i / 7);
      f.perpFlow = { buyShare: 0.5, imbalance: Math.cos(i / 5) / 4, delta: 0, volume: 100 };
      f.oi.change24 = Math.sin(i / 30) / 10;
      f.oi.rank = rank((Math.sin(i / 30) + 1) / 2);
    });
  const short = v2Timeline(make(2400)),
    long = v2Timeline(make(2600));
  assert.deepEqual(long.slice(0, 2400), short);
  assert.equal(short[719].chg720, null);
  assert.ok(short[720].chg720 != null);
});

test("V02 PRI: the residual is the part of z4 that order flow does not explain, from earlier hours only", () => {
  const n = V2.priDays * 24 + 50;
  const frames = hours(n, (f, i) => {
    const x = Math.sin(i * 1.3) / 3;
    f.perpFlow = { buyShare: 0.5, imbalance: x, delta: 0, volume: 100 };
    f.z4 = 2 * x + 0.1 * Math.cos(i * 2.1);
    f.perpRank = rank(0.5);
  });
  // the last hour: strong buying with a flat price, far below what the flow implied
  const last = frames.at(-1)!;
  last.perpFlow = { buyShare: 0.75, imbalance: 0.5, delta: 0, volume: 100 };
  last.z4 = 0;
  last.perpRank = rank(0.9);
  const pts = v2Timeline(frames);
  assert.equal(pts[100].residual, null, "needs 90 days of history first");
  assert.ok(Math.abs(pts.at(-2)!.residual!) < 2);
  assert.ok(pts.at(-1)!.residual! < -V2.priResidual);
  assert.equal(pri(last, pts.at(-1)!), -1);
});

test("V03 RAI and LFR hold only on their registered conditions", () => {
  const f = frame();
  const p = v2Timeline([f])[0];
  f.background = "down";
  f.oi.change168 = 0.05;
  assert.equal(rai(f, { ...p, chg168: 3.5, chg24: 0.5 }), -1);
  assert.equal(rai(f, { ...p, chg168: 2.9, chg24: 0.5 }), 0);
  assert.equal(rai(f, { ...p, chg168: 3.5, chg24: -0.1 }), 0);
  f.oi.change168 = -0.01;
  assert.equal(rai(f, { ...p, chg168: 3.5, chg24: 0.5 }), 0);
  f.background = "up";
  f.oi.change168 = 0.05;
  assert.equal(rai(f, { ...p, chg168: -3.5, chg24: -0.5 }), 1);
  assert.equal(rai(f, { ...p, chg168: null }), null);
  // LFR: a flush within 72 hours, then a rebuild in the direction of price
  const g = frame();
  g.oi.change24 = 0.04;
  g.oi.rank = rank(0.8);
  g.z24 = 1.2;
  assert.equal(lfr(g, { ...p, sinceFlush: 30 }), 1);
  g.z24 = -1.2;
  assert.equal(lfr(g, { ...p, sinceFlush: 30 }), -1);
  assert.equal(lfr(g, { ...p, sinceFlush: null }), 0);
  const flushed = v2Timeline(
    hours(80, (h, i) => {
      h.oi.change24 = i === 0 ? -0.1 : 0.01;
      h.oi.rank = rank(i === 0 ? 0.05 : 0.5);
    }),
  );
  assert.equal(flushed[72].sinceFlush, 72);
  assert.equal(flushed[73].sinceFlush, null);
});

test("V04 the six-way split of the 80% idea and the three new families are all registered", () => {
  const frames = hours(3);
  const ids = v2Trials(frames, v2Timeline(frames)).map((t) => `${t.family}:${t.id}:${t.direction}`);
  assert.deepEqual(ids, [
    "LONG80:abs80:-1",
    "LONG80:rank95:-1",
    "LONG80:persist72:-1",
    "LONG80:chg24:-1",
    "LONG80:chg168:-1",
    "LONG80:chg720:-1",
    "RAI:rai-1:-1",
    "RAI:rai1:1",
    "LFR:lfr1:1",
    "LFR:lfr-1:-1",
    "PRI:pri-1:-1",
    "PRI:pri1:1",
  ]);
  const persist = hours(80, (f) => longAt(f, 0.82));
  assert.equal(v2Timeline(persist)[71].longHours, 72);
});

test("V05 a dimension enters, holds, eases, exits, and a missing reading is invalid, not neutral", () => {
  const r = [0.95, 0.95, 0.95, 0.95, 0.95, 0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
  const frames = hours(r.length + 1, (f, i) => {
    f.accounts.all.rank = rank(r[i] ?? 0.5);
  });
  frames.at(-1)!.accounts.all.share = null;
  const phases = dimsTimeline(frames, v2Timeline(frames)).map((d) => d.find((x) => x.key === "accounts")!);
  assert.deepEqual(
    phases.map((d) => d.phase),
    ["enter", "hold", "hold", "hold", "hold", "ease", "exit", "exit", "exit", "exit", "none", "none", "invalid"],
  );
  assert.equal(phases[3].direction, "long");
  assert.equal(phases[3].hours, 4);
  assert.equal(phases[0].since, frames[0].asOf);
});

test("V06 every stored state carries the V2 dimensions and families", () => {
  const states = stateTimeline(hours(30));
  assert.equal(states[0].v2?.version, V2.version);
  assert.deepEqual(states[0].v2?.dims.map((d) => d.key), ["accounts", "leverage", "flow", "response", "funding"]);
  assert.ok(ENGINE_VERSION.endsWith(V2.version));
});

test("V07 the six questions describe the hour and say plainly that no edge is validated", () => {
  const frames = hours(30, (f) => {
    f.accounts.all.rank = rank(0.96);
    f.accounts.topAccount.share = shares(0.45 / 0.55);
  });
  const s = stateTimeline(frames).at(-1)!;
  const f = frames.at(-1)!;
  const ext = externalDim({ premium: { value: 0.001, t: f.asOf }, etf: null });
  const q = sixQuestions(f, s.v2!.dims, ext, { h24: { all: 0.7, topAccount: 0.6, topPosition: 0.5 }, d7: null }, {
    passed: [{ version: "pmi-study-1.1.1", passed: 0, total: 10 }],
    forwardValidated: false,
  });
  assert.deepEqual(q.map((x) => x.id), ["crowd", "positions", "agree", "spot", "response", "edge"]);
  assert.match(q[0].answer, /多头账户/);
  assert.match(q[0].detail, /按账户个数/);
  assert.match(q[2].answer, /不一致/);
  assert.match(q[2].detail, /24 小时前 70%/);
  assert.equal(q[5].answer, "没有");
  assert.match(q[5].detail, /不是开仓信号/);
  // S00 still gets a description of what is going on
  assert.equal(s.primary, "S00");
  const env = environment(s, s.v2!.dims, ext);
  assert.match(env, /没有一种结构的全部条件同时成立/);
  assert.match(env, /多头账户处于历史高位/);
  assert.match(env, /Coinbase 现货价高于币安/);
  // an active dimension names how it would end
  const acc = s.v2!.dims.find((d) => d.key === "accounts")!;
  assert.match(invalidation(acc)!, /80% 以下即结束/);
  assert.equal(invalidation({ ...acc, direction: null }), null);
});

test("V08 the timeline lists direction changes newest first and ignores readings going missing", () => {
  const p = (asOf: number, state: string, accounts: string | null) => ({
    asOf,
    state,
    confirmed: false,
    dirs: { accounts, leverage: null } as Record<string, string | null>,
  });
  const events = timeline([
    p(1, "S00", null),
    p(2, "S00", "long"),
    p(3, "S01", "long"),
    p(4, "S01", "?"),
    p(5, "S01", null),
  ]);
  assert.deepEqual(events.map((e) => [e.asOf, e.key]), [
    [3, "state"],
    [2, "accounts"],
  ]);
  assert.match(events[1].text, /多头账户处于历史高位/);
});
