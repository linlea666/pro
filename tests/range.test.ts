import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../src/lib/types.ts";
import { newBox, stepBox, type BoxInput } from "../src/lib/range/box.ts";
import { buildBar, checkBar, distribute, profileOf, type FpBar } from "../src/lib/range/footprint.ts";
import { newWarn, stepWarn, type WarnInput } from "../src/lib/range/warn.ts";
import { startFollow, stepFollow } from "../src/lib/range/follow.ts";
import { newLux, stepLux } from "../src/lib/range/lux.ts";
import { initState, replay, step, FP_MODELS } from "../src/lib/range/engine.ts";
import { RANGE_RULES, configHash } from "../src/lib/range/rules.ts";
import { newRma, pushRma } from "../src/lib/range/series.ts";
import { addTrade, completeness, parseArchiveLine, parseApiTrade, type Fp5 } from "../src/lib/data/footprint.ts";

const R = RANGE_RULES;

test("RMA seeds with the SMA of the first len values, like Pine ta.rma", () => {
  const r = newRma(3);
  assert.equal(pushRma(r, 3), null);
  assert.equal(pushRma(r, 6), null);
  assert.equal(pushRma(r, 9), 6);
  assert.equal(pushRma(r, 12), (6 * 2 + 12) / 3);
});

const boxIn = (over: Partial<BoxInput>): BoxInput => ({
  i: 30, t: 30, n: 20, close: 100, high: 101, low: 99, hh: 110, ll: 90, atr: 10, er: 0.2, compression: 0.5,
  vol: 1, signedVol: 0, sumV: 20, sumD: 0, missing: 0, highs: [], lows: [], ...over,
});

test("box: forms when HH − LL ≤ K × ATR; a close equal to the edge does not break it; strictly beyond does", () => {
  const b = newBox();
  assert.equal(stepBox(b, boxIn({ hh: 141, ll: 100, atr: 10 }), "R0", R).event, 0, "41 > 40: no box");
  assert.equal(stepBox(b, boxIn({ hh: 140, ll: 100, atr: 10, t: 777 }), "R0", R).event, 1, "40 ≤ 40: box");
  assert.equal(b.top, 140);
  assert.equal(b.id, 777);
  assert.equal(b.age, 20);
  const eq = stepBox(b, boxIn({ i: 31, close: 140, high: 141, low: 120 }), "R0", R);
  assert.equal(eq.event, 0);
  assert.equal(eq.sh, true, "wick above, close on the edge = sweep");
  const dbl = stepBox(b, boxIn({ i: 32, close: 120, high: 145, low: 95 }), "R0", R);
  assert.deepEqual([dbl.event, dbl.sh, dbl.sl], [0, true, true]);
  assert.equal(stepBox(b, boxIn({ i: 33, close: 140.01 }), "R0", R).event, 2);
  assert.equal(b.lastEnd, 33);
  // the next window may not include the end bar: i − n + 1 > 33 → i ≥ 53
  assert.equal(stepBox(b, boxIn({ i: 52, hh: 140, ll: 100 }), "R0", R).event, 0);
  assert.equal(stepBox(b, boxIn({ i: 53, hh: 140, ll: 100 }), "R0", R).event, 1);
});

test("box: R1 needs ER ≤ 0.35, R2 needs compression ≤ 0.85, R3 counts separate edge touch groups", () => {
  assert.equal(stepBox(newBox(), boxIn({ er: 0.4 }), "R1", R).event, 0);
  assert.equal(stepBox(newBox(), boxIn({ er: 0.35 }), "R1", R).event, 1);
  assert.equal(stepBox(newBox(), boxIn({ compression: 0.9 }), "R2", R).event, 0);
  // 20% band of a 20-wide box = 4: highs ≥ 106 touch the top, lows ≤ 94 touch the bottom
  const highs = [107, 108, 100, 100, 109, 100, ...new Array(14).fill(100)];
  const lows = [93, 100, 100, 92, 100, 100, ...new Array(14).fill(100)];
  assert.equal(stepBox(newBox(), boxIn({ highs, lows }), "R3", R).event, 1, "two top groups (107,108 | 109), two bottom (93 | 92)");
  const one = [107, 108, 109, ...new Array(17).fill(100)];
  assert.equal(stepBox(newBox(), boxIn({ highs: one, lows }), "R3", R).event, 0, "one consecutive run = one touch group");
});

const fpOf = (rows: [number, number, number, number][]): FpBar => {
  const r = rows.map(([lo, hi, buy, sell]) => ({ lo, hi, buy, sell }));
  return { t: 0, rows: r, buy: r.reduce((s, x) => s + x.buy, 0), sell: r.reduce((s, x) => s + x.sell, 0), status: "valid" };
};

test("footprint: distribution conserves volume and delta, splits a row on a bin edge by overlap, keeps outside volume apart", () => {
  const fp = fpOf([[95, 100, 2, 1], [100, 105, 4, 0], [109, 111, 1, 3]]);
  const bins = new Array(4).fill(0), deltas = new Array(4).fill(0);
  const d = distribute(fp, 100, 110, 20, bins, deltas);
  const total = fp.buy + fp.sell;
  assert.ok(Math.abs(bins.reduce((a, b) => a + b, 0) + d.external - total) < 1e-9);
  assert.ok(Math.abs(deltas.reduce((a, b) => a + b, 0) + d.externalDelta - (fp.buy - fp.sell)) < 1e-9);
  // [100,105) over bins of 2.5: half each into bins 0 and 1; [109,111) half inside (bin 3), half outside
  assert.deepEqual(bins.map((x) => +x.toFixed(6)), [2, 2, 0, 2]);
  assert.equal(+d.external.toFixed(6), 3 + 2);
  // inner top band = [108,110): half of the [109,111) row
  assert.equal(+d.innerTop.toFixed(6), 2);
});

test("footprint: POC ties go to the bin nearest the middle (then the lower one); value area ties expand down", () => {
  assert.equal(profileOf([1, 5, 5, 1], 0, 4, 70)!.pocIndex, 1);
  assert.equal(profileOf([5, 1, 1, 5], 0, 4, 70)!.pocIndex, 0);
  const p = profileOf([2, 2, 6, 2, 2], 0, 5, 70)!;
  assert.equal(p.pocIndex, 2);
  // 6 → +2 left (ties go down) → +2 left again = 10 of 14 ≥ 9.8
  assert.deepEqual([p.vaLow, p.vaHigh], [0, 3]);
  assert.equal(profileOf([0, 0], 0, 1, 70), null);
});

test("footprint: quality check and stacked imbalance on adjacent rows only", () => {
  // rows 0..3 contiguous; buy[j] ≥ 3 × sell[j−1] for j = 1,2,3 → three in a row
  const fp = fpOf([[0, 1, 1, 1], [1, 2, 6, 1], [2, 3, 6, 1], [3, 4, 6, 1]]);
  const q = checkBar(fp, 1500, 3);
  assert.equal(q.usable, true);
  assert.equal(q.stackBuy, 3);
  const gap = fpOf([[0, 1, 1, 1], [1, 2, 6, 1], [3, 4, 6, 1], [4, 5, 6, 1]]);
  assert.equal(checkBar(gap, 1500, 3).stackBuy, 1, "the empty bucket 2–3 breaks the run");
  assert.equal(checkBar(fp, 3, 3).reason, 2, "over the row budget");
  assert.equal(checkBar(null, 1500, 3).reason, 1);
  assert.equal(checkBar({ ...fp, buy: 99 }, 1500, 3).reason, 3, "rows do not add up");
});

test("footprint: a bar is partial when any 5-minute part is missing or not valid", () => {
  const cells = [{ t: 0, bucket: 1, buy: 1, sell: 2 }, { t: 300, bucket: 2, buy: 3, sell: 0 }];
  const ok = buildBar(0, 600, 5, cells, new Map([[0, "valid"], [300, "valid"]]));
  assert.equal(ok.status, "valid");
  assert.deepEqual(ok.rows.map((r) => [r.lo, r.hi]), [[5, 10], [10, 15]]);
  assert.equal(buildBar(0, 600, 5, cells, new Map([[0, "valid"]])).status, "partial");
  assert.equal(buildBar(0, 600, 5, [], new Map()).status, "missing");
});

const W = (over: Partial<WarnInput>): WarnInput => ({ i: 0, t: 0, ev: 0, active: true, raw: 1, score: 80, blocked: false, close: 1, lxDir: 1, ...over });
const WR = { persistN: 2, forecastN: 10, jointCut: 75 };

test("warn: freezes on the 2nd same-direction bar, a break on the 10th bar after counts, cancel keeps the prediction", () => {
  const w = newWarn();
  stepWarn(w, W({ i: 0, ev: 1 }), WR);
  assert.equal(w.frozen, 0, "first bar: run 1");
  assert.equal(stepWarn(w, W({ i: 1 }), WR).issued, 1);
  assert.equal(stepWarn(w, W({ i: 2, raw: -1 }), WR).cancel, true);
  assert.equal(w.frozen, 1, "frozen direction never changes");
  assert.equal(stepWarn(w, W({ i: 3, raw: -1 }), WR).issued, 0, "only one warning per box");
  for (let i = 4; i < 11; i++) assert.equal(stepWarn(w, W({ i, raw: -1 }), WR).resolved, 0);
  const o = stepWarn(w, W({ i: 11, ev: -2, active: false }), WR);
  assert.deepEqual([o.resolved, o.lead], [3, 10], "10 bars after the warning, broke the other way: wrong");
});

test("warn: no break within 10 bars → timeout on the 10th; a later break does not change it; new box resets", () => {
  const w = newWarn();
  stepWarn(w, W({ i: 0 }), WR);
  stepWarn(w, W({ i: 1 }), WR);
  for (let i = 2; i < 11; i++) stepWarn(w, W({ i }), WR);
  assert.equal(stepWarn(w, W({ i: 11 }), WR).resolved, 4);
  assert.equal(stepWarn(w, W({ i: 12, ev: 2, active: false }), WR).resolved, 0);
  stepWarn(w, W({ i: 40, ev: 1, raw: -1 }), WR);
  assert.deepEqual([w.frozen, w.outcome, w.run], [0, 0, 1]);
  const blocked = newWarn();
  stepWarn(blocked, W({ i: 0 }), WR);
  assert.equal(stepWarn(blocked, W({ i: 1, blocked: true }), WR).issued, 0, "risk filter holds a new warning");
  assert.equal(stepWarn(blocked, W({ i: 2, score: 70 }), WR).issued, 0, "below 75 points");
  assert.equal(stepWarn(blocked, W({ i: 3, score: null }), WR).issued, 0, "no score = missing data");
});

test("follow: retest within 6 bars, ATR buffer, return into the box ends it as failed", () => {
  const { f, buffered } = startFollow(1, 1, 0, 0, 110, 100, 10, 111, 0.15);
  assert.equal(buffered, false, "1 above the top < 1.5");
  const rr = { followN: 6, retestAtr: 0.25, confirmBuffer: 0.15 };
  assert.deepEqual(stepFollow(f, 1, { h: 115, l: 111.5, c: 113 }, rr).map((e) => e.type), ["retest", "buffer_confirmed"]);
  assert.equal(f.state, 2);
  assert.deepEqual(stepFollow(f, 2, { h: 112, l: 109, c: 109.5 }, rr).map((e) => e.type), ["follow_invalid"]);
  assert.equal(f.state, 3);
  const g = startFollow(2, -1, 0, 0, 110, 100, 10, 99, 0.15).f;
  for (let i = 1; i < 6; i++) stepFollow(g, i, { h: 99, l: 95, c: 96 }, rr);
  assert.deepEqual(stepFollow(g, 6, { h: 99, l: 95, c: 96 }, rr).map((e) => e.type), ["follow_end"]);
  const h = startFollow(3, 1, 0, 0, 110, 100, 10, 111, 0.15).f;
  assert.equal(stepFollow(h, 1, { h: 112, l: 95, c: 99 }, rr)[0].state, 5, "closed below the old bottom");
});

test("lux benchmark: strict <, the forming bar counted twice, the breakout bar counted in the final colour", () => {
  const s = newLux();
  const x = { i: 19, t: 19, n: 20, close: 100, hh: 110, ll: 90, atrN: 5, window: 10, recentV: 40, signed: 2 };
  assert.equal(stepLux(s, x, { sens: 4, forecastN: 10, originalCut: 80 }).formed, false, "20 is not < 20");
  const o = stepLux(s, { ...x, atrN: 5.01 }, { sens: 4, forecastN: 10, originalCut: 80 });
  assert.equal(o.formed, true);
  assert.equal(s.d, 12, "window 10 + this bar's 2 again");
  assert.equal(s.age, 20);
  const c = stepLux(s, { ...x, i: 20, close: 111, signed: -30 }, { sens: 4, forecastN: 10, originalCut: 80 });
  assert.deepEqual(c.closed, { id: 19, actual: 1, finalDir: -1, priorDir: 1 }, "the break bar's −30 flips the final colour");
});

/** volatile warm-up, then a tight range, then a break up; tbv leans to buying inside the range */
function series(): Candle[] {
  const out: Candle[] = [];
  let p = 100;
  for (let i = 0; i < 70; i++) {
    p += i % 2 ? 6 : -5;
    out.push({ t: i * 3600, o: p, h: p + 8, l: p - 8, c: p + (i % 3) - 1, v: 100, tbv: 50 });
  }
  const base = p;
  for (let i = 70; i < 110; i++) {
    const c = base + ((i * 7) % 5) - 2;
    out.push({ t: i * 3600, o: c - 0.5, h: c + 2, l: c - 2, c, v: 100, tbv: 70 });
  }
  for (let i = 110; i < 130; i++) {
    const c = base + 12 + (i - 110);
    out.push({ t: i * 3600, o: c - 1, h: c + 1, l: c - 2, c, v: 100, tbv: 60 });
  }
  return out;
}

test("engine: a box forms, breaks up and is followed; footprint models are missing without footprint, K-line models are not", () => {
  const c = series();
  const r = replay(c);
  const formed = r.events.filter((e) => e.type === "box_formed");
  assert.ok(formed.length >= 1);
  assert.ok(r.events.some((e) => e.type === "break_up"));
  const inBox = r.snaps.find((s) => s.t >= 100 * 3600 && s.active)!;
  for (const m of FP_MODELS) assert.equal(inBox.models[m], null, m);
  assert.notEqual(inBox.models.A, null);
  assert.equal(inBox.models.M2t, 1, "70% taker buying");
  assert.equal(inBox.j0.data, false);
  assert.equal(inBox.j0.stage, "数据不足");
});

test("engine: prefix invariance — events up to bar k are the same whether or not later bars exist", () => {
  const c = series();
  const full = replay(c).events;
  for (const k of [60, 90, 111, 125]) {
    const part = replay(c.slice(0, k)).events;
    const cut = c[k - 1].t;
    assert.deepEqual(part, full.filter((e) => e.t <= cut), `k=${k}`);
  }
});

test("engine: resuming from a JSON checkpoint gives exactly the same snapshots and events", () => {
  const c = series();
  const once = replay(c);
  const head = replay(c.slice(0, 95));
  const saved = JSON.parse(JSON.stringify(head.state));
  const rest = replay(c.slice(95), () => null, R, Infinity, saved);
  assert.deepEqual([...head.events, ...rest.events], once.events);
  assert.deepEqual(rest.snaps.at(-1), once.snaps.at(-1));
});

test("engine: with real-looking footprint, J0 has data, profile conserves volume, POC sits inside the box", () => {
  const c = series();
  const fpOf = (t: number): FpBar | null => {
    const bar = c.find((x) => x.t === t)!;
    // two rows covering the bar's range, buying dominant
    const mid = (bar.h + bar.l) / 2;
    const rows = [{ lo: bar.l, hi: mid, buy: 30, sell: 20 }, { lo: mid, hi: bar.h, buy: 40, sell: 10 }];
    return { t, rows, buy: 70, sell: 30, status: "valid" };
  };
  const r = replay(c, fpOf);
  const s = r.snaps.find((x) => x.t >= 100 * 3600 && x.active)!;
  assert.equal(s.profileOK, true);
  assert.ok(s.poc! >= s.lo! && s.poc! <= s.hi!);
  assert.ok(Math.abs(s.conservation!) < 1e-6);
  assert.equal(s.models.M2, 1);
  assert.equal(s.j0.data, true);
  assert.ok(r.events.some((e) => e.model === "J0" && e.type === "warn_up"), "40% net buying for 5 bars, compressed ATR → frozen up-warning");
  const st = initState();
  for (const x of c) step(st, x, fpOf);
  assert.equal(st.i, c.length - 1);
});

test("config hash changes with any rule", () => {
  assert.notEqual(configHash(R), configHash({ ...R, n: 21 }));
  assert.equal(configHash(R), configHash({ ...R }));
});

test("aggTrade: buyer-is-maker means taker SELL; duplicates are not counted twice; id gaps make a bar partial", () => {
  const bars = new Map<number, Fp5>();
  const seen = new Set<number>();
  const tr = parseArchiveLine("3533987381,61959.2,1.516,8300806799,8300806839,1795132800058,true")!;
  assert.deepEqual(tr, { id: 3533987381, price: 61959.2, qty: 1.516, ms: 1795132800058, buyerMaker: true });
  assert.equal(parseArchiveLine("agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker"), null);
  addTrade(bars, tr, 5, seen);
  assert.equal(addTrade(bars, tr, 5, seen), false);
  const buy = parseApiTrade({ a: 3533987382, p: "61961.0", q: "0.5", T: 1795132800100, m: false })!;
  addTrade(bars, buy, 5, seen);
  const b = bars.get(1795132800)!;
  assert.deepEqual([b.buy, b.sell, b.n], [0.5, 1.516, 2]);
  assert.deepEqual([...b.cells.keys()], [12391, 12392]);
  assert.equal(completeness(b, 3533987380).status, "valid");
  assert.equal(completeness(b, 3533987370).reason, "缺 10 条成交");
  addTrade(bars, { ...buy, id: 3533987390 }, 5, seen);
  assert.equal(completeness(b, null).status, "partial");
});

test("backtest: a hand-computed 1x trade with fees, slippage on both sides and settled funding", async () => {
  const { tradeReturn } = await import("../src/lib/range/research.ts");
  // long 100 → 110, slip 0.02%: fill 100.02, exit 109.978; fee 0.06% of (100.02 + 109.978) / 100; funding +0.01% × 3 paid by the long
  const r = tradeReturn(1, 100, 110, 0.06, 0.02, [0.0001, 0.0001, 0.0001]);
  const gross = (109.978 - 100.02) / 100, fees = (0.0006 * (100.02 + 109.978)) / 100, fund = -0.0003;
  assert.ok(Math.abs(r.retPct - 100 * (gross - fees + fund)) < 1e-9);
  assert.ok(Math.abs(r.fundingPct! - -0.03) < 1e-12);
  // short receives positive funding; no funding data → null, not 0
  const s = tradeReturn(-1, 100, 90, 0.06, 0.02, null);
  assert.equal(s.fundingPct, null);
  assert.ok(Math.abs(s.retPct - 100 * ((-1 * (90 * 1.0002 - 100 * 0.9998)) / 100 - (0.0006 * (100 * 0.9998 + 90 * 1.0002)) / 100)) < 1e-9);
});

test("research: same engine, boxes and warnings add up, splits are chronological, trades never overlap per model", async () => {
  const { rangeResearch } = await import("../src/lib/range/research.ts");
  const c: Candle[] = [];
  for (let k = 0; k < 6; k++) c.push(...series().map((x) => ({ ...x, t: x.t + k * 130 * 3600 })));
  const r = rangeResearch({ coin: "T", tf: "1h", candles: c });
  assert.equal(r.boxes.closed + r.boxes.censored, r.boxes.all);
  for (const m of ["J0", "J0t", "LUX"] as const) {
    const w = r.warnings.all[m];
    assert.equal(w.hit + w.wrong + w.timeout + w.censored, w.issued, m);
  }
  assert.ok(r.cuts.valid < r.cuts.test);
  const byModel = new Map<string, { entryIdx: number; exitIdx: number }[]>();
  for (const t of r.tradeList) (byModel.get(t.model) ?? byModel.set(t.model, []).get(t.model)!).push(t);
  for (const ts of byModel.values()) for (let k = 1; k < ts.length; k++) assert.ok(ts[k].entryIdx > ts[k - 1].exitIdx - 1);
  assert.equal(r.warnings.all.J0.issued, 0, "no footprint → no J0 warning");
});
