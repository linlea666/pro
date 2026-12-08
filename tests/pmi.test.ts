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
import { RULES, CONFIRM } from "../src/lib/pmi/rules.ts";
import {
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
const { migrate, SCHEMA_VERSION, getDb } =
  await import("../src/lib/server/db.ts");
const { storeMetrics, storeBars, storeFunding } =
  await import("../src/lib/pmi/store.ts");
const {
  parseQuery,
  researchReport,
  dashboard,
  realtimePrice,
} = await import("../src/lib/pmi/page.ts");
const { acquireLease, missingSlots } = await import("../src/lib/pmi/sync.ts");
const { readRaw, readBars, readFunding } = await import("../src/lib/pmi/adapters.ts");
const {
  computeAndStoreStates,
  readState,
  pointOf,
  inputHash,
  stateJobDue,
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
  migrate(d);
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
      "pmi_locks",
      "pmi_metrics",
      "pmi_reports",
      "pmi_revisions",
      "pmi_states",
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
  const first = computeAndStoreStates(now);
  assert.ok(first.frames > 11000);
  assert.ok(first.stored > 2200 && first.stored < 2300);
  assert.equal(first.written, first.stored);
  const stored = readState(now);
  assert.ok(stored);
  assert.equal(stored.frame.asOf, pointOf(now));
  assert.equal(stored.inputHash, inputHash(stored.frame));
  // the same input recomputed writes nothing
  assert.equal(computeAndStoreStates(now).written, 0);
  // the event log reads the table instead of running the engine
  assert.equal(recordLatestEvent(now), true);
  assert.equal(recordLatestEvent(now), false);
  assert.equal(stateJobDue(now), false);
  assert.equal(stateJobDue(now + 3600), true);
});

test("T14 the dashboard carries six observations per side and a live price that stays out of the state", async () => {
  const body = dashboard(1_700_000_000);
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
