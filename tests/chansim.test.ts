import { test } from "node:test";
import assert from "node:assert/strict";
import { account, CHANSIM_RULES, higherIndex, passFilter, PRODUCTS, settle, sightChan, simulate, wilderAtr, type SimTrade } from "../src/lib/ta/chansim.ts";
import { computeChanSim } from "../src/lib/chansim.ts";
import type { Candle } from "../src/lib/types.ts";
import { readFileSync } from "node:fs";

/** 真实走势：BTC 日线 499 根（TD 回归用的同一份），换成任意周期的时间戳 */
const REAL: number[][] = JSON.parse(readFileSync(new URL("./fixtures/td-btc-1d.json", import.meta.url), "utf8")).candles;
const real = (step: number): Candle[] => REAL.map((r, i) => ({ t: T0 + i * step, o: r[1], h: r[2], l: r[3], c: r[4], v: 1 }));

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);

/** 来回摆动的价格：周期 `period` 根，振幅逐渐变化，够画出笔和中枢 */
function wave(n: number, step: number, period = 24, base = 100): Candle[] {
  const out: Candle[] = [];
  let prev = base;
  for (let i = 0; i < n; i++) {
    const c = base + 10 * Math.sin((2 * Math.PI * i) / period) + 4 * Math.sin((2 * Math.PI * i) / (period * 7.3)) + i * 0.002;
    out.push({ t: T0 + i * step, o: prev, h: Math.max(prev, c) + 0.6, l: Math.min(prev, c) - 0.6, c, v: 1 });
    prev = c;
  }
  return out;
}

const flat = (rows: [number, number, number, number][], step = 3600): Candle[] => rows.map(([o, h, l, c], i) => ({ t: T0 + i * step, o, h, l, c, v: 1 }));

test("wilder ATR starts at bar 14 with the simple average", () => {
  const b = flat(Array.from({ length: 20 }, () => [100, 101, 99, 100] as [number, number, number, number]));
  const a = wilderAtr(b);
  assert.ok(Number.isNaN(a[13]));
  assert.equal(a[14], 2);
  assert.equal(a[19], 2);
});

test("sightings are recorded at the bar they first appear, with that bar's close, after the pivot", () => {
  const b = real(3600);
  const run = sightChan(b, 3600, 0, 150);
  assert.ok(run.sightings.length >= 5);
  for (const s of run.sightings) {
    assert.ok(s.k > s.gi, "a point can only appear after its pivot bar");
    assert.equal(s.seenT, b[s.k].t + 3600);
    assert.equal(s.seenPrice, b[s.k].c);
    assert.equal(s.t, b[s.gi].t);
    assert.ok(s.k - s.gi <= CHANSIM_RULES.fresh);
    assert.ok(s.k >= 149, "nothing before the window is full");
    assert.ok(s.last >= s.k);
  }
  for (const s of run.late) assert.ok(s.k - s.gi > CHANSIM_RULES.fresh && s.k > 149, "late points are old pivots that showed up after the window moved");
  // 同一个点（类型 + 端点）只记一次
  const keys = run.sightings.map((s) => s.type + s.gi);
  assert.equal(new Set(keys).size, keys.length);
});

test("settle: stop first on the same bar, gaps fill at the open, 2R target", () => {
  const rows: [number, number, number, number][] = Array.from({ length: 20 }, () => [100, 101, 99, 100]);
  // 第 20 根开盘 100 做多、止损 98；第 21 根先碰止损
  rows.push([100, 100.5, 99.5, 100], [99, 105, 97, 104]);
  let b = flat(rows);
  const run = { bars: b, atr: wilderAtr(b), byK: new Map() };
  const s1 = settle(run, 20, 1, 98, "X2");
  assert.equal(s1.why, "止损");
  assert.equal(s1.xi, 21);
  assert.equal(s1.exit, 98);
  // 跳空低开到 97：按开盘价成交
  rows[21] = [97, 98, 96, 97];
  b = flat(rows);
  const s2 = settle({ bars: b, atr: wilderAtr(b), byK: new Map() }, 20, 1, 98, "X2");
  assert.equal(s2.exit, 97);
  assert.ok(s2.r < -1.4);
  // 2R：入场 100、止损 98 → 104
  rows[21] = [100.5, 104.5, 100, 104];
  b = flat(rows);
  const s3 = settle({ bars: b, atr: wilderAtr(b), byK: new Map() }, 20, 1, 98, "X2");
  assert.equal(s3.why, "止盈 2R");
  assert.equal(s3.exit, 104);
  assert.ok(Math.abs(s3.r - (2 - (CHANSIM_RULES.cost * 100) / 2)) < 1e-9);
});

test("settle: a trade still open on the last bar is marked open", () => {
  const rows: [number, number, number, number][] = Array.from({ length: 22 }, () => [100, 101, 99.5, 100]);
  const b = flat(rows);
  const s = settle({ bars: b, atr: wilderAtr(b), byK: new Map() }, 20, 1, 98, "XC");
  assert.equal(s.open, true);
  assert.equal(s.why, "还拿着");
});

test("higher-timeframe index only uses closed bars", () => {
  const lo = flat(Array.from({ length: 8 }, () => [1, 1, 1, 1] as [number, number, number, number]), 900);
  const hi = flat(Array.from({ length: 3 }, () => [1, 1, 1, 1] as [number, number, number, number]), 3600);
  // 第 0–2 根 15 分钟收盘时 1 小时还没有收盘的；第 3 根收盘 = 第 0 根 1 小时收盘
  assert.deepEqual(higherIndex(lo, 900, hi, 3600), [-1, -1, -1, 0, 0, 0, 0, 1]);
});

test("filters", () => {
  const hi = { bars: flat([[1, 1, 1, 105]]), zg: [100], zd: [90], lastSide: [1] };
  assert.equal(passFilter("F0", hi, -1, 1), true);
  assert.equal(passFilter("F1", hi, 0, 1), true);
  assert.equal(passFilter("F1", hi, 0, -1), false);
  assert.equal(passFilter("F2", hi, 0, 1), true);
  assert.equal(passFilter("F2", hi, 0, -1), false);
  assert.equal(passFilter("F2", hi, -1, 1), false);
});

test("simulate holds one trade at a time and records why points were skipped", () => {
  const lo = sightChan(real(900), 900, 0, 150);
  const hi = sightChan(real(3600).slice(0, 140), 3600, 0, 60);
  const { trades, skips } = simulate({ id: "short", cls: "A", filter: "F0", exit: "XC" }, lo, hi, 900, 3600);
  assert.ok(trades.length > 0);
  for (let i = 1; i < trades.length; i++) assert.ok(trades[i].entryT >= trades[i - 1].exitT - 900, "no overlapping trades");
  for (const t of trades) {
    assert.ok(t.side === 1 ? t.stop < t.entry : t.stop > t.entry);
    assert.ok(t.entryT >= t.seenT, "entry comes after the point appears");
  }
  for (const s of skips) assert.ok(["大级别方向不同", "已经拿着一笔", "离止损太近", "离止损太远", "下一根还没开盘"].includes(s.why));
});

test("account compounds 1% risk per closed trade and reports the open one separately", () => {
  const mk = (r: number, exitT: number, open = false): SimTrade => ({
    product: "short", side: 1, type: "3买", pointT: 0, pointPrice: 1, seenT: 0, seenPrice: 1, entryT: exitT - 10, entry: 1, stop: 0.9, exitT, exit: 1, r, open, why: open ? "还拿着" : "止损",
  });
  const a = account([mk(2, 100), mk(-1, 200), mk(0.5, 300, true)], 0);
  assert.equal(a.trades, 2);
  assert.equal(a.wins, 1);
  assert.ok(Math.abs(a.end - 1000 * 1.02 * 0.99 * 1.005) < 1e-9);
  assert.equal(a.openR, 0.5);
  assert.ok(Math.abs(a.maxDd - 0.01) < 1e-9);
  const later = account([mk(2, 100), mk(-1, 200)], 150);
  assert.equal(later.trades, 1);
});

test("the three products are the pre-registered rows, and only the lead is a candidate", () => {
  assert.deepEqual(PRODUCTS.map((p) => `${p.tf} ${p.cls} ${p.filter} ${p.exit}`), ["15m A F2 X2", "4h A F2 XC", "1h 1 F2 XO"]);
  assert.deepEqual(PRODUCTS.filter((p) => p.candidate).map((p) => p.id), ["lead"]);
});

test("page assembly runs on synthetic series", () => {
  const series = { "15m": wave(2000, 900), "1h": wave(1200, 3600, 20), "4h": wave(900, 14400, 18), "1d": wave(800, 86400, 16) };
  const now = (series["15m"][1999].t + 900) * 1000;
  const page = computeChanSim("BTC", series, now);
  assert.equal(page.products.length, 3);
  assert.equal(page.asOf, series["15m"][1999].t + 900);
  assert.equal(page.products[2].windows.at(-1)!.label, "前瞻起点以来");
  for (const tf of ["15m", "1h", "4h"] as const) for (const r of page.signals[tf]) assert.ok(r.seenT > r.pointT);
});
