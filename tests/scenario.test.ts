import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../src/lib/types.ts";
import { aggregate, evaluateBtc, HOUR, START } from "../src/lib/scenario/btc.ts";
import { evidence } from "../src/lib/scenario/context.ts";

const hour = (n: number, o: number, h: number, l: number, c: number): Candle => ({ t: START + n * HOUR, o, h, l, c, v: 10 });
const rise = [
  hour(0, 61500, 63000, 61500, 62950),
  hour(1, 62950, 65800, 62900, 65700),
  hour(2, 65700, 67900, 65600, 67800),
  hour(3, 67800, 69000, 67600, 67700),
  hour(4, 67700, 69000, 67600, 67700),
  hour(5, 67700, 69500, 67600, 69400),
  hour(6, 69400, 70000, 67500, 67600),
];
const run = (bars: Candle[], count = bars.length) => evaluateBtc(bars, START + count * HOUR);
const shapes = (bars: Candle[], count = bars.length) => run(bars, count).events.filter(e => e.shape);

test("BTC: uncapped first closed-hour wick and new-high engulf without a 4h downturn", () => {
  assert.deepEqual(shapes(rise, 3), []);
  const events = shapes(rise);
  assert.deepEqual(events.map(e => e.end), [START + 4 * HOUR, START + 7 * HOUR]);
  assert.match(events[0].title, /首次出现长上影/);
  assert.match(events[0].detail, /69,000.*4.5%/);
  assert.match(events[1].title, /再次试高出现看跌吞没/);
  for (let n = 1; n <= rise.length; n++) assert.deepEqual(run(rise, n), run(rise.slice(0, n)));
});

test("BTC: intrabar wick vanishes; both shapes on one closed candle generate one event", () => {
  const bars = [hour(0, 62800, 63100, 62700, 63000), hour(1, 63000, 65000, 62500, 62700)];
  assert.deepEqual(shapes(bars, 1), []);
  assert.match(shapes(bars)[0].title, /长上影、看跌吞没/);
  assert.equal(shapes(bars).length, 1);
  assert.deepEqual(shapes([bars[0], { ...bars[1], c: 64950 }]), []);
});

test("BTC: falling away from prior high is silent; a separate retest can notify again", () => {
  const bars = rise.slice(0, 4).concat(hour(4, 66500, 67000, 66000, 66200), hour(5, 67000, 68800, 66800, 66900));
  assert.deepEqual(shapes(bars).map(e => e.end), [START + 4 * HOUR, START + 6 * HOUR]);
  assert.equal(shapes([hour(0, 61000, 62000, 60800, 60900)]).length, 0);
});

test("BTC: a confirmed low near 51k changes the meaning of a 69k shape", () => {
  const bars: Candle[] = [];
  for (let n = -120; n < 0; n++) bars.push(hour(n, 61000, 61200, 60800, 61100));
  for (let n = 0; n < 4; n++) bars.push(hour(n, 61000, 61100, 57000, 57500));
  for (let n = 4; n < 8; n++) bars.push(hour(n, 57500, 57700, 51200, 51800));
  for (let n = 8; n < 12; n++) bars.push(hour(n, 52500, 59500, 52300, 59000));
  bars.push(hour(12, 59000, 68000, 58500, 67800), hour(13, 67800, 69450, 67300, 67500));
  const v = evaluateBtc(bars, START + 14 * HOUR);
  assert.equal(v.anchorLow, 51200);
  assert.equal(v.stage, "低位后的反弹");
  assert.match(v.events.filter(e => e.shape).at(-1)!.title, /低位反弹/);
  assert.equal(v.events.some(e => e.title === "开始观察反弹试高"), false);
});

test("UTC aggregation skips incomplete buckets and never consumes future daily/weekly bars", () => {
  assert.deepEqual(aggregate(rise.slice(1), HOUR, 4), []);
  assert.deepEqual(aggregate(rise, HOUR, 4)[0], { ...rise[0], h: 69000, c: 67700, v: 40 });
  const day = 24 * HOUR;
  const daily = Array.from({ length: 500 }, (_, i) => ({ t: START - (450 - i) * day, o: 61000, h: 62000, l: 59000, c: 61500 + i, v: 10 }));
  const end = START + 10 * day;
  const sample = evidence(daily, end);
  assert.ok(sample.threeDay && sample.week);
  assert.ok(sample.week.end <= end && sample.threeDay.end <= end);
  assert.deepEqual(sample, evidence(daily.filter(b => b.t + day <= end), end));
});

test("BTC: hourly rejection during intact 4h uptrend, then stop watching after structural failure", () => {
  const bars: Candle[] = [];
  for (let n = -220; n < 0; n++) bars.push(hour(n, 60500, 60600, 60400, 60500));
  const advance = (target: number) => {
    const last = bars.at(-1)!;
    for (let k = 0; k < 4; k++) {
      const o = last.c + (target - last.c) * k / 4, c = last.c + (target - last.c) * (k + 1) / 4;
      bars.push(hour((last.t - START) / HOUR + k + 1, o, Math.max(o, c) + 20, Math.min(o, c) - 20, c));
    }
  };
  for (const p of [62000,62500,61500,61800,63500,64100,62700,63000,65000,66000,68000]) advance(p);
  const n = (bars.at(-1)!.t - START) / HOUR + 1;
  const early = evaluateBtc([...bars, hour(n,68000,69000,67600,67700)], Infinity);
  const signal = early.events.filter(e => e.shape).at(-1)!;
  assert.equal(signal.end % (4 * HOUR), HOUR);
  assert.match(signal.detail, /4 小时高点、低点均抬高/);
  for (const p of [69000,62000,61500,70000,69500]) advance(p);
  const ended = evaluateBtc(bars, Infinity);
  assert.equal(ended.stage, "观察回落");
  const broken = ended.events.find(e => e.title.includes("结束本轮试高"))!;
  assert.ok(ended.events.every(e => !e.shape || e.end <= broken.end));
  const bull = evaluateBtc(bars, Infinity, () => true);
  assert.equal(bull.stage, "提前转牛条件已满足");
  assert.equal(bull.events.at(-1)!.title, bull.stage);
});

test("live preview uses the developing hour, suppresses gaps and stale bars, and clears a disappearing wick", async () => {
  const { quoteFromBars } = await import("../src/lib/scenario/quote.ts");
  const last = { t: START, o: 63000, h: 65000, l: 62500, c: 62700, v: 1 };
  const prior = Array.from({ length: 12 }, (_, i) => ({
    t: START - 3600 + i * 300, o: 62800, h: 63100, l: 62700, c: 63000, v: 1,
  }));
  const quote = (bars: Candle[], seconds: number, stored = false) => quoteFromBars(bars, "test", (START + seconds) * 1000, stored)!;
  assert.deepEqual(quote([...prior, last], 15).hour?.shapes, ["长上影", "看跌吞没"]);
  assert.deepEqual(quote([...prior, { ...last, c: 64950 }], 20).hour?.shapes, []);
  assert.equal(quote([last, { ...last, t: START + 600 }], 620).hour, null);
  assert.equal(quote([last], 3600).hour, null);
  assert.equal(quote([last], 3600).asOf, START + 300);
  assert.equal(quote([last], 15, true).hour, null);
});
