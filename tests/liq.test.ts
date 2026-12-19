import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketOf, runLiqMap, LIQ_RULES, type OiPoint } from "../src/lib/liq/engine.ts";
import { buildLiqView, ladderOf, realSummary, usdText, zonesOf } from "../src/lib/liq/view.ts";
import { parseForceOrder, parseMetricsOi } from "../src/lib/data/liq.ts";
import { barsNeeded, hourlyCloses, isLiqWindow, LIQ_WINDOWS } from "../src/lib/liq/page.ts";
import type { Candle } from "../src/lib/types.ts";
import Database from "better-sqlite3";
import { migrate, SCHEMA_VERSION } from "../src/lib/server/db.ts";

const B = 300;
const T0 = 1_800_000_000 - (1_800_000_000 % 3600);
const ONE = { tiers: [{ lev: 10, w: 1 }], mmr: 0, windowSec: 7 * 86400 };

/** 5 分钟 K 线：[高, 低, 收]，开盘 = 上一根收盘 */
function bars(rows: [number, number, number][]): Candle[] {
  return rows.map(([h, l, c], i) => ({ t: T0 + i * B, o: i ? rows[i - 1][2] : c, h, l, c, v: 1 }));
}
const oiSeries = (vals: number[]): OiPoint[] => vals.map((oi, i) => ({ t: T0 + i * B, oi }));

test("bucket widths", () => {
  assert.equal(bucketOf("BTC", 47000), 100);
  assert.equal(bucketOf("ETH", 3000), 5);
  assert.equal(bucketOf("SOL", 150), 0.2);
  assert.equal(bucketOf("DOGE", 0.3), 0.0005);
});

test("new open interest adds a long and a short at each leverage's liquidation price", () => {
  // 典型价 100：10 倍、维持保证金 0 → 多头 90、空头 110
  const b = bars([
    [100, 100, 100],
    [100, 100, 100],
  ]);
  const m = runLiqMap("X", b, oiSeries([1000, 1010, 1010]), { rules: ONE });
  assert.equal(m.coverage.withOi, 2);
  assert.ok(Math.abs(m.total.long - 10 * 90) < 1e-6);
  assert.ok(Math.abs(m.total.short - 10 * 110) < 1e-6);
  assert.ok(Math.abs(m.flows.long.added - 900) < 1e-6);
  // 只有一个多头档和一个空头档
  const withLong = m.buckets.filter((x) => x.long > 0);
  assert.equal(withLong.length, 1);
  assert.ok(withLong[0].p <= 90 && withLong[0].p + m.step > 90);
});

test("the default leverage tiers add up to one and use the maintenance margin", () => {
  assert.ok(Math.abs(LIQ_RULES.tiers.reduce((a, x) => a + x.w, 0) - 1) < 1e-9);
  const b = bars([[100, 100, 100]]);
  const m = runLiqMap("X", b, oiSeries([0.0001, 1]), {});
  // 100 倍：多头强平 100 × (1 − 0.01 + 0.005) = 99.5
  const near = m.buckets.filter((x) => x.long > 0 && x.p >= 99);
  assert.equal(near.length, 1);
});

test("a later bar whose low reaches the long liquidation sweeps it; the opening bar does not", () => {
  const b = bars([
    [100, 100, 100],
    [100, 99, 100],
    [100, 89.5, 95],
  ]);
  // 第三根扫掉 10 个多头、持仓量少 10：加回一半后还少 5，按比例平掉空头
  const m = runLiqMap("X", b, oiSeries([1000, 1010, 1010, 1000]), { rules: ONE, sweepFrom: 0, sweptSince: 0 });
  assert.equal(m.total.long, 0);
  assert.ok(Math.abs(m.flows.long.swept - 900) < 1e-6);
  assert.equal(m.sweeps.length, 3);
  assert.ok(Math.abs(m.sweeps[2].long - 900) < 1e-6);
  assert.equal(m.sweptByBucket.length, 1);
  assert.ok(Math.abs(m.sweptByBucket[0].long - 900) < 1e-6);
});

test("falling open interest closes both sides in proportion, after the liquidations it caused", () => {
  const b = bars([
    [100, 100, 100],
    [100, 100, 100],
  ]);
  // +10，然后 −5：两边各剩一半
  const m = runLiqMap("X", b, oiSeries([1000, 1010, 1005]), { rules: ONE });
  assert.ok(Math.abs(m.total.long - 450) < 1e-6);
  assert.ok(Math.abs(m.total.short - 550) < 1e-6);
  assert.ok(Math.abs(m.flows.long.closed - 450) < 1e-6);
  // 一根里扫掉的量的一半先加回去：扫掉 10 个多头、持仓量少 5 → 不算平仓
  const b2 = bars([
    [100, 100, 100],
    [100, 89, 95],
  ]);
  const m2 = runLiqMap("X", b2, oiSeries([1000, 1010, 1005]), { rules: ONE });
  assert.equal(m2.flows.short.closed, 0);
  assert.ok(Math.abs(m2.total.short - 1100) < 1e-6);
});

test("positions expire after the window, and a bar without open interest only sweeps", () => {
  const b = bars([
    [100, 100, 100],
    [100, 100, 100],
    [100, 100, 100],
  ]);
  const m = runLiqMap("X", b, oiSeries([1000, 1010]), { rules: { ...ONE, windowSec: 2 * B } });
  assert.equal(m.coverage.withOi, 1);
  assert.equal(m.total.long, 0);
  assert.ok(Math.abs(m.flows.long.expired - 900) < 1e-6);
});

test("snapshots and the heat map", () => {
  const rows: [number, number, number][] = Array.from({ length: 24 }, () => [100, 100, 100]);
  const b = bars(rows);
  const oi = oiSeries(Array.from({ length: 25 }, (_, i) => 1000 + i));
  const m = runLiqMap("X", b, oi, { rules: ONE, snapAt: [T0 + 6 * B], heatFrom: T0, heatStepSec: 3600, heatPadPct: 15 });
  assert.equal(m.snaps.length, 1);
  assert.equal(m.snaps[0].t, T0 + 6 * B);
  assert.ok(m.snaps[0].total.long < m.total.long);
  assert.ok(m.heat);
  assert.equal(m.heat!.times.length, 2);
  assert.equal(m.heat!.cells[0].length, m.heat!.cells[1].length);
  // 第二列比第一列多
  const s = (c: number[]) => c.reduce((a, x) => a + x, 0);
  assert.ok(s(m.heat!.cells[1]) > s(m.heat!.cells[0]));
});

test("zones merge neighbouring buckets and grade strength against the side's average", () => {
  const step = 100;
  const buckets = [
    { p: 47000, long: 0, short: 10 },
    { p: 47500, long: 0, short: 100 },
    { p: 47600, long: 0, short: 80 },
    { p: 47700, long: 0, short: 10 },
    { p: 45000, long: 50, short: 0 },
  ];
  const zs = zonesOf(buckets, 46900, step, "short");
  assert.equal(zs[0].lo, 47500);
  assert.equal(zs[0].hi, 47700);
  assert.equal(zs[0].usd, 180);
  assert.ok(zs[0].distPct > 1.2 && zs[0].distPct < 1.3);
  assert.equal(zs[0].strength, "极高");
  const zl = zonesOf(buckets, 46900, step, "long");
  assert.equal(zl.length, 1);
  assert.ok(zl[0].distPct < 0);
});

test("the ladder spans the price and merges rows", () => {
  const l = ladderOf([{ p: 47000, long: 0, short: 5 }, { p: 46000, long: 3, short: 0 }], 46500, 100, 5, 48);
  assert.ok(l.rows.length <= 48);
  assert.ok(l.rows[0].p > l.rows[l.rows.length - 1].p);
  assert.equal(l.rows.reduce((a, r) => a + r.short, 0), 5);
  assert.equal(l.rows.reduce((a, r) => a + r.long, 0), 3);
});

test("the view explains a two-hour change by its parts", () => {
  const rows: [number, number, number][] = Array.from({ length: 60 }, (_, i) => (i === 50 ? [111, 100, 100] : [100, 100, 100]));
  const b = bars(rows);
  const oi = oiSeries(Array.from({ length: 61 }, (_, i) => (i < 10 ? 1000 + i : 1010)));
  const end = T0 + 60 * B;
  const map = runLiqMap("X", b, oi, { rules: ONE, snapAt: [end - 2 * 3600], sweepFrom: end - 86400, sweptSince: end - 2 * 3600 });
  const v = buildLiqView({ map, changeHours: [2], sweptHours: 2, orders: [], ordersSince: null, nowMs: end * 1000, ladderPct: 10, heatPrice: [] });
  const c = v.changes[0];
  assert.equal(c.hours, 2);
  assert.ok(c.short.swept > 0);
  assert.ok(Math.abs(c.short.change + c.short.swept - c.short.added + c.short.closed + c.short.expired) < 1e-6);
  assert.ok(c.sweptAt && c.sweptAt.side === "short");
  assert.ok(v.lines.some((x) => x.includes("被价格扫掉")));
  assert.equal(v.zones.short.length, 0);
  assert.ok(v.zones.long.length > 0);
  assert.ok(v.headline.includes("下方"));
});

test("real liquidations: windows, hourly bars and the biggest", () => {
  const now = (T0 + 86400) * 1000;
  const orders = [
    { t: now - 30 * 60_000, side: "long" as const, price: 100, usd: 5 },
    { t: now - 3 * 3600_000, side: "short" as const, price: 100, usd: 7 },
    { t: now - 30 * 3600_000, side: "short" as const, price: 100, usd: 100 },
  ];
  const r = realSummary(orders, now, now - 48 * 3600_000);
  assert.deepEqual(r.windows.map((w) => [w.hours, w.long, w.short]), [[1, 5, 0], [4, 5, 7], [24, 5, 7]]);
  assert.equal(r.bars.length, 24);
  assert.equal(r.barSec, 3600);
  assert.equal(r.bars.reduce((a, h) => a + h.long + h.short, 0), 12);
  assert.equal(r.biggest[0].usd, 7);
  // 7 天：多一行 7 天合计，6 小时一根柱子，最大的一笔算进来
  const w = realSummary(orders, now, now - 48 * 3600_000, 168);
  assert.deepEqual(w.windows.map((x) => x.hours), [1, 4, 24, 168]);
  assert.equal(w.windows[3].short, 107);
  assert.equal(w.barSec, 6 * 3600);
  assert.equal(w.bars.length, 28);
  assert.equal(w.bars.reduce((a, h) => a + h.long + h.short, 0), 112);
  assert.equal(w.biggest[0].usd, 100);
  // 30 天：每天一根
  const m = realSummary(orders, now, null, 720);
  assert.equal(m.barSec, 86400);
  assert.equal(m.bars.length, 30);
});

test("statistics windows: a shorter window counts only newer positions", () => {
  // 前半段持仓量涨（开仓），后半段不动；24 小时窗口应把 2 天前开的当作过期
  const n = 3 * 288;
  const b = bars(Array.from({ length: n }, () => [100, 100.2, 99.8] as [number, number, number]));
  const oi = b.map((x, i) => ({ t: x.t + 300, oi: 1000 + (i < 288 ? i : 288) }));
  const long7 = runLiqMap("BTC", b, oi, { rules: { ...LIQ_RULES, windowSec: 7 * 86400 } }).total.long;
  const long1 = runLiqMap("BTC", b, oi, { rules: { ...LIQ_RULES, windowSec: 86400 } }).total.long;
  assert.ok(long7 > 0);
  assert.ok(long1 < long7 * 0.01);
  assert.ok(isLiqWindow("30d") && !isLiqWindow("90d"));
  assert.equal(LIQ_WINDOWS["30d"].hours, 720);
  assert.ok(barsNeeded("30d") >= 31 * 288);
});

test("parsing the force-order stream and archive metrics", () => {
  const o = parseForceOrder({ e: "forceOrder", o: { s: "BTCUSDT", S: "SELL", q: "0.5", z: "0.5", p: "46000", ap: "46100", T: 1700000000000 } });
  assert.deepEqual(o, { coin: "BTC", t: 1700000000000, side: "long", price: 46100, qty: 0.5, usd: 23050 });
  assert.equal(parseForceOrder({ o: { s: "SOLUSDT", S: "BUY", z: "1", ap: "1", T: 1 } }), null);
  assert.equal(parseForceOrder({ o: { s: "ETHUSDT", S: "BUY", z: "0", ap: "1", T: 1 } }), null);
  assert.equal(parseForceOrder({ o: { s: "ETHUSDT", S: "BUY", z: "2", ap: "3000", T: 5 } })?.side, "short");
  const csv = "create_time,symbol,sum_open_interest,sum_open_interest_value\n2026-12-17 00:05:00,BTCUSDT,90000.5,4200000000\n2026-12-17 00:10:00,BTCUSDT,90010,4200000000\n";
  const pts = parseMetricsOi(csv);
  assert.equal(pts.length, 2);
  assert.equal(pts[0].t % 300, 0);
  assert.equal(pts[1].oi, 90010);
});

test("money text and hourly closes", () => {
  assert.equal(usdText(2.171e9), "21.7 亿");
  assert.equal(usdText(2.6e7), "2,600 万");
  assert.equal(usdText(-2e6), "−200 万");
  const b = bars(Array.from({ length: 24 }, () => [1, 1, 1] as [number, number, number]));
  const h = hourlyCloses(b, T0);
  assert.equal(h.length, 2);
  assert.equal(h[0].t % 3600, 0);
  assert.ok(hourlyCloses(b, T0, 4 * 3600).length <= 1);
});

test("migration 18 only adds the two liquidation tables", () => {
  const d = new Database(":memory:");
  migrate(d, 17);
  const before = d.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
  migrate(d, 18);
  assert.ok(SCHEMA_VERSION >= 18);
  const after = d.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
  for (const row of before) assert.deepEqual(after.find((x) => x.name === row.name), row, row.name);
  const old = new Set(before.map((r) => r.name));
  assert.deepEqual(after.filter((r) => !old.has(r.name)).map((r) => r.name).sort(), ["liq_oi", "liq_orders", "sqlite_sequence"].filter((n) => !old.has(n)));
});
