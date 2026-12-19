import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Candle } from "../src/lib/types.ts";
import { anchorAt, groupOf, fromChan, fromLight, fromPa, fromPlan, fromSignals, fromWatch, type FwdRecord } from "../src/lib/forward/collect.ts";
import { ruleName } from "../src/lib/forward/names.ts";
import { buildSeries, fwdVerdict, HOLD, isLive, MIN_N, ruleStats, settle } from "../src/lib/forward/settle.ts";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sl-fwd-"));
process.env.LOG_LEVEL = "error";
process.env.MASTER_KEY = "ab".repeat(32);
const { getDb } = await import("../src/lib/server/db.ts");
const { closedTfs, insertRecords, readRecords } = await import("../src/lib/server/forward.ts");

const close = 1_760_000_400; // a 15-minute close (and a 4-hour one)

type AnyView = Parameters<typeof fromWatch>[0];
const watchView = (turnT: number | null, startT: number, big: unknown = null) =>
  ({
    coin: "BTC", end: close, atr1h: 400, buf: 0.8, big, impulse: null,
    long: {
      dir: 1, state: turnT ? "turned" : "watch", level: { price: 82500, kind: "prevWeek", name: "上周低点" },
      event: { startT, attempt: 1, newExtremes: [{ t: startT, price: 82400 }], turn: turnT ? { t: turnT, entry: 83100, stop: 81812, extreme: 82150 } : null },
    },
    short: { dir: -1, state: "far", level: null, event: null },
  }) as unknown as AnyView;

test("watch: a turn at the last close is recorded with the page's entry and stop; an old one is not", () => {
  const r = fromWatch(watchView(close - 900, close - 40 * 900), close - 1800);
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].rule, r[0].t, r[0].entry, r[0].stop, r[0].size, r[0].dir], ["watch.turn", close, 83100, 81812, 1, 1]);
  assert.equal(fromWatch(watchView(close - 10 * 900, close - 40 * 900), close - 1800).length, 0);
});

test("watch: against the daily trend the turn is half size (the page's rule)", () => {
  const big = { day: { dir: -1 }, week: { dir: -1 }, dir: -1 };
  assert.equal(fromWatch(watchView(close - 900, close - 40 * 900, big), close - 1800)[0].size, 0.5);
});

test("watch: a fresh touch is the knife-catching control, filled at the level with the stop beyond it", () => {
  const r = fromWatch(watchView(null, close - 900), close - 1800);
  assert.equal(r.length, 1);
  assert.equal(r[0].rule, "watch.touch");
  assert.equal(r[0].entry, 82500);
  assert.equal(r[0].stop, 82500 - 0.8 * 400);
  assert.equal(r[0].detail?.fillDuring, true);
});

test("plans: an active plan, its near stop and a defend each make a record; waiting plans none", () => {
  const side = (s: "long" | "short", status: string) => ({
    side: s, kind: "breakout", status, entry: 100, entryT: close - 14400, alignment: "against", size: "half", warnings: [],
    invalidation: { stop: 95 }, near: { stop: 98 }, defend: null,
  });
  const p = { coin: "ETH", framework: "4h", tf: "4h", atr: 3, long: side("long", "active"), short: side("short", "watch") } as unknown as Parameters<typeof fromPlan>[0];
  const r = fromPlan(p, close - 2 * 14400);
  assert.deepEqual(r.map((x) => x.rule), ["plan4h.breakout", "plan4h.near"]);
  assert.equal(r[0].t, close);
  assert.equal(r[0].size, 0.5);
  assert.equal(r[1].stop, 98);
});

test("price action: only entered setups within the risk band", () => {
  const x = (eT: number | null, ok: boolean) => ({ kind: "engulf", dir: -1, eT, entry: 50, stop: 52, ok, loc: "key", trend: "with" });
  const v = { coin: "BTC", pf: "1h", atr: 1, recent: [x(close - 3600, true), x(close - 3600, false), x(null, true)] } as unknown as Parameters<typeof fromPa>[0];
  const r = fromPa(v, close - 7200);
  assert.equal(r.length, 1);
  assert.equal(r[0].rule, "pa.1h.engulf");
  assert.equal(r[0].detail?.textbook, true);
});

test("chan: trades are recorded at the close the point first appeared", () => {
  const page = { coin: "BTC", products: [{ product: { id: "short", tf: "15m" }, trades: [{ side: 1, seenT: close, entry: 101, stop: 99, type: "2买", pointPrice: 98, seenPrice: 100.5, entryT: close }] }] } as unknown as Parameters<typeof fromChan>[0];
  const r = fromChan(page, close - 3600);
  assert.equal(r[0].rule, "chan.short");
  assert.equal(r[0].atr, 2);
});

test("signals and flips: only those on the last closed bar", () => {
  const c = Array.from({ length: 5 }, (_, i) => ({ t: close - (5 - i) * 3600, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  const atr = [1, 1, 1, 1, 1];
  const r = fromSignals("BTC", "1h", c, atr, [{ key: "td9_buy", side: "bull", idx: [2, 4] }, { key: "x", side: "bear", idx: [3] }], [{ id: "keltner", up: [4], down: [1] }], close - 7200);
  assert.deepEqual(r.map((x) => `${x.rule}:${x.dir}`), ["sig.1h.td9_buy:1", "flip.1h.keltner:up:1"]);
  assert.equal(r[0].t, close);
});

test("lights: recorded only when the colour changes to green or red, never on the first round", () => {
  assert.equal(fromLight("BTC", "4h", "green", undefined, close, 1, 1).length, 0);
  assert.equal(fromLight("BTC", "4h", "green", "green", close, 1, 1).length, 0);
  assert.equal(fromLight("BTC", "4h", "yellow", "green", close, 1, 1).length, 0);
  assert.equal(fromLight("BTC", "4h", "red", "yellow", close, 1, 1)[0].dir, -1);
});

test("anchor: uses only the moves before the bar, on a grid of one per cooldown", () => {
  // a slow random-ish walk, then a sharp drop over the last 20 bars
  const c: Candle[] = [];
  let p = 100;
  for (let i = 0; i < 400; i++) {
    p *= 1 + 0.01 * Math.sin(i * 1.7) + 0.002;
    c.push({ t: i * 86400, o: p, h: p, l: p, c: p, v: 1 });
  }
  for (let i = 0; i < 20; i++) {
    p *= 0.97;
    c.push({ t: c.length * 86400, o: p, h: p, l: p, c: p, v: 1 });
  }
  // walking forward bar by bar (as the job does): the drop shows up, never twice within the cooldown
  const hits: { n: number; dir: number }[] = [];
  for (let n = 300; n <= c.length; n++) {
    const a = anchorAt(c.slice(0, n), 10);
    if (a) hits.push({ n, dir: a.dir });
  }
  assert.ok(hits.some((h) => h.n > 401 && h.dir === -1), JSON.stringify(hits));
  for (let k = 1; k < hits.length; k++) assert.ok(hits[k].n - hits[k - 1].n >= 10);
  // the answer for a bar does not depend on bars after it
  const at = hits[hits.length - 1].n;
  assert.deepEqual(anchorAt(c.slice(0, at), 10), anchorAt([...c, ...c.slice(-5)].slice(0, at), 10));
});

function bars(n: number, f: (i: number) => number, step = 3600): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const c = f(i), o = f(Math.max(0, i - 1));
    return { t: i * step, o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5, c, v: 1 };
  });
}

test("settle: a long that is stopped loses about 1R; holding is measured against the period's random", () => {
  const c = bars(400, (i) => (i < 300 ? 100 + (i % 2) : 100 - (i - 300) * 0.5));
  const s = buildSeries(c, "1h");
  const rec: FwdRecord = { rule: "x", coin: "BTC", tf: "1h", dir: 1, t: c[300].t + 3600, entry: c[300].c, stop: c[300].c - 3, atr: 2, size: 1 };
  const r = settle(rec, s);
  assert.ok(r.follow != null && r.follow < -0.99 && r.follow > -1.2, `follow ${r.follow}`);
  assert.ok(r.hold != null && r.hold < 0);
  assert.ok(r.ctl != null);
  // not enough bars yet: still running
  const late = settle({ ...rec, t: c[395].t + 3600, stop: null }, s);
  assert.equal(late.follow, null);
  assert.equal(HOLD["1h"], 24);
});

test("settle: a fill during the bar that also touches the stop counts as stopped (as E19)", () => {
  const c = bars(200, (i) => 100 + (i % 3));
  const s = buildSeries(c, "1h");
  const rec: FwdRecord = { rule: "watch.touch", coin: "BTC", tf: "1h", dir: 1, t: c[150].t + 3600, entry: c[150].l + 0.2, stop: c[150].l + 0.1, atr: 1, size: 1, detail: { fillDuring: true } };
  assert.ok(settle(rec, s).follow! <= -1);
});

test("stats: only live records count; the account uses the size", () => {
  const rec = (t: number, late: boolean, size = 1) => ({ rec: { rule: "x", coin: "BTC", tf: "1h" as const, dir: 1 as const, t, entry: 1, stop: 0.5, atr: 1, size, recordedAt: (t + (late ? 7200 : 60)) * 1000 }, s: { follow: 2, exitT: t + 10, r2: 2, hold: 1, ctl: 0.5 } });
  const st = ruleStats("x", [rec(1000, false), rec(2000, true), rec(3000, false, 0.5)]);
  assert.equal(st.n, 3);
  assert.equal(st.live, 2);
  assert.equal(st.done, 2);
  assert.equal(st.edge, 0.5);
  assert.ok(Math.abs(st.equity - 1000 * 1.02 * 1.01) < 1e-9);
  assert.equal(isLive({ t: 100, recordedAt: 100_000 + 1_800_000 }), true);
  assert.equal(ruleName("flip.4h.keltner:up"), "指标翻转 4 小时 · 肯特纳通道 转多");
  assert.equal(ruleName("pa.1h.pin"), "裸 K 1 小时 · 长影线");
  assert.equal(ruleName("sig.1d.td_buy9"), "信号 日线 · TD 跌势 9（做多）");
});

test("db: records are written once and can never be changed", () => {
  const r: FwdRecord = { rule: "watch.turn", coin: "BTC", tf: "15m", dir: 1, t: close, entry: 83100, stop: 81812, atr: 400, size: 1, detail: { a: 1 } };
  assert.equal(insertRecords([r, r], "test|p0"), 1);
  assert.equal(insertRecords([r], "test|p0"), 0);
  const rows = readRecords({ prefix: "watch." });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].detail, { a: 1 });
  assert.throws(() => getDb().prepare("UPDATE fwd_signals SET entry = 1").run(), /append-only/);
  assert.deepEqual(closedTfs(close), ["15m", "1h"]);
  assert.deepEqual(closedTfs(86400 * 20000), ["15m", "1h", "4h", "1d"]);
});

test("verdict: too few is too few; better needs size, t and both BTC and ETH not negative", () => {
  const base = { edge: 0.3, edgeN: MIN_N, edgeT: 2.5, edgeBtc: 0.2, edgeEth: 0.1 };
  assert.equal(fwdVerdict({ ...base, edgeN: MIN_N - 1 }), "few");
  assert.equal(fwdVerdict(base), "better");
  assert.equal(fwdVerdict({ ...base, edgeEth: -0.05 }), "same");
  assert.equal(fwdVerdict({ ...base, edge: 0.05 }), "same");
  assert.equal(fwdVerdict({ ...base, edge: -0.3, edgeT: -2.4 }), "worse");
  assert.equal(groupOf("flip.4h.keltner:up"), "信号与指标");
  assert.equal(groupOf("impulse"), "盯盘");
  assert.equal(groupOf("plan1d.near"), "交易计划");
});

test("stats: the edge t-value and per-coin edges", () => {
  const row = (coin: string, hold: number) => ({ rec: { rule: "x", coin, tf: "1h" as const, dir: 1 as const, t: 1, entry: 1, stop: null, atr: 1, size: 1, recordedAt: 1000 }, s: { follow: hold, exitT: 2, r2: null, hold, ctl: 0 } });
  const st = ruleStats("x", [row("BTC", 1), row("BTC", 3), row("ETH", -1)]);
  assert.equal(st.edgeBtc, 2);
  assert.equal(st.edgeEth, -1);
  assert.ok(st.edgeT != null && Math.abs(st.edgeT - 1 / (2 / Math.sqrt(3))) < 1e-9);
});
