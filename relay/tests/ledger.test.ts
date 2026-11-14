import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFills,
  closeMissing,
  closesRound,
  findRoundStart,
  matchClosed,
  newRound,
  openRound,
  reconcile,
  toClosed,
  type Round,
} from "../src/ledger.ts";
import type { Fill, UpClosed, UpPosition } from "../src/upstream.ts";

const open = (symbol: string, side: "long" | "short", ts: number, size: number): Fill => ({ symbol, side, action: "open", ts, size, price: 1 });
const close = (symbol: string, side: "long" | "short", ts: number, size: number): Fill => ({ symbol, side, action: "close", ts, size, price: 1 });
const pos = (symbol: string, side: "long" | "short", size: number, ctime = 0): UpPosition => ({
  symbol, side, size, lever: 10, entry_px: 1, margin: 1, notional: 1, margin_mode: "cross", ctime,
});
const hist = (symbol: string, side: "long" | "short", create: number, utime: number, total = 1): UpClosed => ({
  symbol, side, lever: 10, open_px: 1000.32541836, close_px: 917.8120394, open_total: total, close_total: total, pnl: 1, create_ms: create, utime_ms: utime,
});

test("§5.1 验收向量：历史记录复用台账的 position_id 和 opened_ms", () => {
  const rounds: Round[] = [];
  applyFills(rounds, "10", [
    open("ZECUSDT", "short", 1794382082050, 200),
    open("ZECUSDT", "short", 1794382090000, 199.789),
    open("ETHUSDT", "short", 1794321533434, 10),
    open("SKHYNIXUSDT", "long", 1794183274506, 5),
  ]);
  const vectors: [string, "long" | "short", number, number][] = [
    ["ZECUSDT", "short", 1794382082050, 1794382082050],
    ["ETHUSDT", "short", 1794321533433, 1794321533434],
    ["SKHYNIXUSDT", "long", 1794183274505, 1794183274506],
  ];
  for (const [sym, side, create, fillTs] of vectors) {
    const r = matchClosed(rounds, hist(sym, side, create, create + 1e8));
    assert.ok(r, sym);
    const c = toClosed("10", hist(sym, side, create, create + 1e8), r);
    assert.equal(c.opened_ms, fillTs, sym);
    assert.equal(c.position_id, `10-${sym}-${side}-${fillTs}`, sym);
  }
  assert.equal(openRound(rounds, "ZECUSDT", "short")!.position_id, "10-ZECUSDT-short-1794382082050");
});

test("Closed：保证金、full、找不到台账时用 createTime", () => {
  const c = toClosed("10", { ...hist("ZECUSDT", "short", 1794382082050, 1794549843678, 399.789), close_total: 399.789 }, undefined);
  assert.equal(c.position_id, "10-ZECUSDT-short-1794382082050");
  assert.equal(c.opened_ms, 1794382082050);
  assert.ok(Math.abs(c.margin - (1000.32541836 * 399.789) / 10) < 1e-6);
  assert.equal(c.full, true);
  assert.equal(toClosed("10", { ...hist("A", "long", 1, 2, 10), close_total: 4 }, undefined).full, false);
});

test("台账：加仓、部分减仓、全部平仓、再开新一轮", () => {
  const rounds: Round[] = [];
  applyFills(rounds, "10", [open("BTCUSDT", "long", 100, 1), open("BTCUSDT", "long", 200, 0.5), close("BTCUSDT", "long", 300, 0.7)]);
  let r = openRound(rounds, "BTCUSDT", "long")!;
  assert.equal(r.opened_ms, 100);
  assert.ok(Math.abs(r.size - 0.8) < 1e-9);
  applyFills(rounds, "10", [close("BTCUSDT", "long", 400, 0.8), open("BTCUSDT", "long", 500, 2)]);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].open, false);
  assert.equal(rounds[0].closed_ms, 400);
  assert.equal(rounds[0].closed_by, "fill");
  r = openRound(rounds, "BTCUSDT", "long")!;
  assert.equal(r.opened_ms, 500);
  assert.equal(r.position_id, "10-BTCUSDT-long-500");
  // a close with no open round (predates the ledger) is ignored
  assert.equal(applyFills(rounds, "10", [close("ETHUSDT", "short", 600, 1)]).size, 0);
});

test("对齐快照：已知仓位按快照校准数量；看似全平但快照仍在 → 继续这一轮", () => {
  const rounds: Round[] = [];
  applyFills(rounds, "10", [open("BTCUSDT", "long", 100, 1), close("BTCUSDT", "long", 300, 0.995)]);
  assert.equal(rounds[0].open, false);
  // a snapshot from before the closing fill: same round, stays closed
  let rec = reconcile(rounds, [pos("BTCUSDT", "long", 1)], 250);
  assert.equal(rec.assigned.get("BTCUSDT|long"), rounds[0]);
  assert.equal(rounds[0].open, false);
  // a newer snapshot still shows 0.005 left: the round was not flat
  rec = reconcile(rounds, [pos("BTCUSDT", "long", 0.005)], 400);
  assert.equal(rounds[0].open, true);
  assert.equal(rounds[0].size, 0.005);
  assert.equal(rec.unknown.length, 0);
  // unknown positions are reported
  rec = reconcile(rounds, [pos("ETHUSDT", "short", 3)], 500);
  assert.equal(rec.unknown.length, 1);
});

test("快照里消失的仓位结束这一轮，但快照之后才开的不算", () => {
  const rounds: Round[] = [];
  applyFills(rounds, "10", [open("BTCUSDT", "long", 100, 1), open("ETHUSDT", "long", 900, 1)]);
  closeMissing(rounds, [], 500);
  assert.equal(openRound(rounds, "BTCUSDT", "long"), undefined);
  assert.equal(rounds[0].closed_by, "snapshot");
  assert.equal(rounds[0].closed_ms, 500);
  assert.ok(openRound(rounds, "ETHUSDT", "long"));
});

test("往回找开仓：跨过部分减仓、加仓，找到从空仓起的第一笔开仓", () => {
  // newest first; holding 1.5 at t=1000
  const fills = [
    open("BTCUSDT", "long", 900, 0.5),
    close("BTCUSDT", "long", 800, 1),
    open("BTCUSDT", "long", 700, 1.2),
    open("BTCUSDT", "long", 600, 0.8),
    close("BTCUSDT", "long", 500, 2), // the previous round ends here
    open("BTCUSDT", "long", 400, 2),
  ];
  assert.deepEqual(findRoundStart(fills, 1.5, 1000, 0, false), { opened_ms: 600, src: "search" });
  // not enough history yet
  assert.equal(findRoundStart(fills.slice(0, 3), 1.5, 1000, 0, false), "more");
  // upstream has nothing older: the earliest opening fill seen
  assert.deepEqual(findRoundStart(fills.slice(0, 3), 1.5, 1000, 0, true), { opened_ms: 700, src: "earliest" });
  // the previous round's close is a hard boundary
  assert.deepEqual(findRoundStart(fills.slice(0, 3).concat(fills.slice(4)), 99, 1000, 500, false), { opened_ms: 700, src: "earliest" });
  // fills after the snapshot do not count
  assert.deepEqual(findRoundStart([open("BTCUSDT", "long", 1100, 5), ...fills], 1.5, 1000, 0, false), { opened_ms: 600, src: "search" });
  assert.equal(findRoundStart([], 1, 1000, 0, true), "none");
});

test("历史记录：只结束满足条件的一轮；首次看到时间的轮次按时间段匹配", () => {
  const r = newRound("10", "BTCUSDT", "long", 5000, 1, 5000, "seen");
  assert.equal(matchClosed([r], hist("BTCUSDT", "long", 1000, 9000)), r);
  assert.equal(matchClosed([r], hist("BTCUSDT", "long", 8000, 9000)), undefined);
  assert.equal(matchClosed([r], hist("BTCUSDT", "short", 1000, 9000)), undefined);
  assert.ok(closesRound(r, hist("BTCUSDT", "long", 1000, 9000)));
  assert.ok(!closesRound(r, { ...hist("BTCUSDT", "long", 1000, 9000), close_total: 0.5 }));
  r.last_open_ms = 20000; // added to after the close
  assert.ok(!closesRound(r, hist("BTCUSDT", "long", 1000, 9000)));
});
