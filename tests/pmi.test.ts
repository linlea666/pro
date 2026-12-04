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
  flow,
  oiChange,
  rollingRanks,
  premium,
} from "../src/lib/pmi/math.ts";
import {
  parsePerpMetrics,
  parsePmiBars,
  parsePmiFunding,
} from "../src/lib/data/pmi-metrics.ts";
import { computeFrames } from "../src/lib/pmi/features.ts";
import { classify, stateEvents, stateTimeline } from "../src/lib/pmi/state.ts";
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
const { parseQuery } = await import("../src/lib/pmi/page.ts");
const { acquireLease } = await import("../src/lib/pmi/sync.ts");
const rank = (value: number | null) => ({
  value,
  n: 8760,
  spanHours: 8760,
  coverage: 1,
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
    },
    perpFlow: { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 },
    spotFlow: { buyShare: 0.5, imbalance: 0, delta: 0, volume: 100 },
    perpRank: rank(0.5),
    spotRank: rank(0.5),
    funding: null,
    sweepLow: false,
    sweepHigh: false,
    breakUp: false,
    breakDown: false,
    recentDown: false,
    recentUp: false,
    crowdHours: 0,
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
  setFlow(g, -0.5, 0.5);
  assert.ok(classify(g).tags.includes("S11"));
  assert.equal(classify(g).confirmedReversal, false);
  assert.ok(classify(mirror(g)).tags.includes("S12"));
});
test("T07 S00/unknown are distinct; 83% longs + strong spot up does not imply bearish", () => {
  const f = frame();
  assert.equal(classify(f).primary, "S00");
  f.missing.push({ feature: "oi", reason: "missing" });
  assert.equal(classify(f).primary, "unknown");
  f.missing = [];
  f.local = "up";
  f.background = "up";
  build(f);
  setFlow(f, 0.5, 0.5);
  assert.equal(classify(f).primary, "S05");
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
  storeMetrics([observation(2)]);
  assert.equal(
    (
      getDb().prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as {
        n: number;
      }
    ).n,
    1,
  );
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
    (d.prepare("SELECT COUNT(*) n FROM pmi_metrics").get() as { n: number }).n,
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
