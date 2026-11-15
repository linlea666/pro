import { test } from "node:test";
import assert from "node:assert/strict";
import { STABLE_FACT, stableLine, stableRankText, stableView, type StableDay } from "../src/lib/flows/stable.ts";
import { parseChart, parseMovers } from "../src/lib/data/stablecoins.ts";
import { forbiddenPhrase } from "../src/lib/tdbrief.ts";

const DAY = 86400;
const start = Date.parse("2025-01-01T00:00:00Z") / 1000;
const iso = (i: number) => new Date((start + i * DAY) * 1000).toISOString().slice(0, 10);
/** 400 天：前面每天 +1 亿，最后 30 天每天 −5 亿 */
function series(): StableDay[] {
  const out: StableDay[] = [];
  let v = 2.5e11;
  for (let i = 0; i < 400; i++) {
    v += i < 370 ? 1e8 : -5e8;
    out.push({ day: iso(i), total: v });
  }
  return out;
}
const nowSec = start + 399 * DAY + 3600;

test("stableView：30 天变化、排位、同方向的币", () => {
  const v = stableView(series(), [
    { symbol: "USDT", now: 1.7e11, change: -8e9 },
    { symbol: "USDC", now: 7e10, change: -3.5e9 },
    { symbol: "USDS", now: 5e9, change: -1.7e9 },
    { symbol: "RLUSD", now: 2.8e9, change: 4e8 },
  ], nowSec)!;
  assert.equal(v.day, iso(399));
  assert.equal(Math.round(v.change), -1.5e10);
  assert.ok(v.pct < -0.05 && v.pct > -0.06);
  assert.equal(v.rank, 0);
  assert.deepEqual(v.movers.map((m) => m.symbol), ["USDT", "USDC"]);
  assert.equal(v.series.length, 365);
  assert.match(stableLine(v), /30 天 −150 亿（−5\.\d%），减得最多的是 USDT −80\.0 亿、USDC −35\.0 亿/);
  assert.equal(stableRankText(v.rank), "在之前一年里属于最低的 1%");
});

test("stableView：过期、不够 30 天、缺 30 天前那天都返回 null", () => {
  assert.equal(stableView(series(), [], nowSec + 10 * DAY), null);
  assert.equal(stableView(series().slice(0, 20), [], start + 19 * DAY), null);
  const gap = series().filter((d) => d.day !== iso(369));
  assert.equal(stableView(gap, [], nowSec), null);
  assert.equal(stableView([], [], nowSec), null);
});

test("排位文案和研究结论不说预测性的话", () => {
  assert.equal(stableRankText(null), null);
  assert.equal(stableRankText(0.5), "在之前一年里大小居中");
  assert.equal(stableRankText(0.95), "在之前一年里属于最高的 5%");
  assert.equal(forbiddenPhrase(STABLE_FACT), null);
  assert.match(STABLE_FACT, /不是征兆/);
});

test("解析 DefiLlama 返回", () => {
  const chart = [
    { date: String(start + DAY), totalCirculatingUSD: { peggedUSD: 2e11 } },
    { date: String(start), totalCirculatingUSD: { peggedUSD: 1.9e11 } },
    { date: "x", totalCirculatingUSD: { peggedUSD: 1 } },
    { date: String(start + 2 * DAY), totalCirculatingUSD: {} },
  ];
  assert.deepEqual(parseChart(chart), [{ day: iso(0), total: 1.9e11 }, { day: iso(1), total: 2e11 }]);
  assert.equal(parseChart(chart, 1).length, 1);
  assert.throws(() => parseChart({}));
  const m = parseMovers({ peggedAssets: [{ symbol: "USDT", circulating: { peggedUSD: 10 }, circulatingPrevMonth: { peggedUSD: 12 } }, { symbol: "X", circulating: {} }] });
  assert.deepEqual(m, [{ symbol: "USDT", now: 10, change: -2 }]);
  assert.throws(() => parseMovers({}));
});
