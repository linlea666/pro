import { test } from "node:test";
import assert from "node:assert/strict";
import { CHANGE_BARS, changeText, distText, lastChange, playCase, playLines, sameSnap } from "../src/lib/ta/playbook.ts";
import type { KeyLevel, WatchEvent, WatchSide } from "../src/lib/ta/watch.ts";

const A = 100;
const side = (x: Partial<WatchSide> & { dir: 1 | -1 }): WatchSide => ({ t: 0, state: "far", level: null, distAtr: null, event: null, atr1h: A, ...x });
const event = (x: Partial<WatchEvent> = {}): WatchEvent => ({
  startT: 1000,
  bars: 10,
  extreme: 9_900,
  extremeT: 1000,
  bounce: null,
  attempt: 1,
  newExtremes: [{ t: 1000, price: 9_900 }],
  reclaimed: false,
  turn: null,
  hourTurned: false,
  stop: 9_820,
  ...x,
});
const lows: KeyLevel[] = [
  { price: 10_000, kind: "prevWeek" },
  { price: 10_020, kind: "prevDay" },
  { price: 9_880, kind: "swing4h" },
  { price: 9_500, kind: "swing1d" },
];

test("playCase: the zone holds the levels merged into the watched one, in the watch's order", () => {
  const s = side({ dir: 1, state: "near", level: { price: 10_000, kind: "prevWeek", name: "上周低点" }, distAtr: -1 });
  const c = playCase(s, lows, 10_100, 10_100)!;
  assert.deepEqual([c.zone.lo, c.zone.hi], [10_000, 10_020]);
  assert.deepEqual(c.zone.names, ["上周低点", "前一日低点"]);
  // the next station is beyond the zone by more than the merge distance
  assert.equal(c.next?.price, 9_880);
  assert.equal(c.breakAt, 9_990);
  assert.equal(c.stop, null);
  assert.equal(distText(c.distPct), "在现价下方 1.0%");
});

test("playCase: the next station is one price has not reached yet", () => {
  const s = side({ dir: 1, state: "falling", level: { price: 10_000, kind: "prevWeek", name: "上周低点" }, distAtr: 0.2, event: event({ extreme: 9_870 }) });
  const c = playCase(s, lows, 9_980, 9_980)!;
  // 9,880 is within the merge distance of the low already made
  assert.equal(c.next?.price, 9_500);
  assert.equal(c.through, true);
  assert.equal(c.stop, 9_820);
});

test("playCase: no level, no case", () => {
  assert.equal(playCase(side({ dir: -1 }), [], 10_000, 10_000), null);
});

test("playLines: once turned only a new extreme undoes it; through the zone, the after line says it happened", () => {
  const turn = { t: 2000, entry: 10_050, stop: 9_820, extreme: 9_900 };
  const turned = playCase(side({ dir: 1, state: "turned", level: { price: 10_000, kind: "prevWeek", name: "上周低点" }, event: event({ turn }) }), lows, 10_050, 10_060)!;
  const l = playLines(turned);
  assert.match(l.wait, /已转强：入场参考 10,050/);
  assert.match(l.after, /再创新低（越过 9,900）/);
  assert.match(l.stop, /止损 9,820/);

  const through = playCase(side({ dir: 1, state: "falling", level: { price: 10_000, kind: "prevWeek", name: "上周低点" }, event: event() }), lows, 9_950, 9_950)!;
  assert.match(playLines(through).after, /^已经收盘跌破 9,990/);
  const short = playCase(side({ dir: -1, state: "near", level: { price: 10_500, kind: "prevDay", name: "前一日高点" } }), [{ price: 10_500, kind: "prevDay" }], 10_400, 10_400)!;
  const ls = playLines(short);
  assert.equal(ls.when, "冲到这里");
  assert.match(ls.after, /收盘冲破 10,510 → 这条先不看，上方一时没有更近的关键位/);
});

test("changeText and lastChange: the last difference, described", () => {
  const level = { price: 10_000, kind: "prevWeek" as const, name: "上周低点" };
  const near = side({ dir: 1, state: "near", level });
  const falling = side({ dir: 1, state: "falling", level, event: event() });
  const watching = side({ dir: 1, state: "watching", level, event: event({ reclaimed: true }) });
  const again = side({ dir: 1, state: "falling", level, event: event({ attempt: 2 }) });
  assert.match(changeText(near, falling), /「靠近」→「别接」：碰到上周低点 10,000，新的一轮开始/);
  assert.match(changeText(falling, watching), /扫过后收回/);
  assert.match(changeText(watching, again), /重新等（第 2 次）/);
  assert.equal(sameSnap(falling, side({ ...falling, event: event({ extreme: 9_850 }) })), true);

  // now watching for 3 bars, falling before that
  const states = [watching, watching, watching, falling, falling];
  const ch = lastChange(watching, (k) => states[k] ?? null, (k) => 10_000 - k * 900);
  assert.equal(ch.t, 10_000 - 2 * 900);
  assert.match(ch.text, /「别接」→「观察」/);

  const still = lastChange(near, () => near, () => 0);
  assert.equal(still.t, null);
  assert.match(still.text, /至少 24 小时没变/);
  let calls = 0;
  lastChange(near, () => (calls++, near), () => 0);
  assert.equal(calls, CHANGE_BARS);
});
