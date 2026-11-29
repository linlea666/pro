import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Candle } from "../src/lib/types.ts";
import type { Fp5 } from "../src/lib/data/footprint.ts";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sl-range-"));
process.env.LOG_LEVEL = "error";
const { getDb, migrate, SCHEMA_VERSION } = await import("../src/lib/server/db.ts");
const { store } = await import("../src/lib/data/klines.ts");
const { advanceRange, currentLineage, readEvents, verifyRange, closedAfter } = await import("../src/lib/range/live.ts");
const { replay } = await import("../src/lib/range/engine.ts");
const { setState } = await import("../src/lib/server/settings.ts");
const { pickRangeAlerts, rangeAlertMailText, mergeRangeAlertConfig, DEFAULT_RANGE_ALERT } = await import("../src/lib/server/rangealert.ts");
const { __feedForTest } = await import("../src/lib/server/tradefeed.ts");
const { readFpBars, storeFp, completeness, pruneFootprint, fpLookup, addTrade, reconcile } = await import("../src/lib/data/footprint.ts");

const H = 3600;
const T0 = 1_700_000_000 - (1_700_000_000 % H);

/** volatile warm-up, a tight range, a break up (same shape as range.test.ts) */
function series(): Candle[] {
  const out: Candle[] = [];
  let p = 100;
  for (let i = 0; i < 70; i++) {
    p += i % 2 ? 6 : -5;
    out.push({ t: T0 + i * H, o: p, h: p + 8, l: p - 8, c: p + (i % 3) - 1, v: 100, tbv: 50 });
  }
  const base = p;
  for (let i = 70; i < 110; i++) {
    const c = base + ((i * 7) % 5) - 2;
    out.push({ t: T0 + i * H, o: c - 0.5, h: c + 2, l: c - 2, c, v: 100, tbv: 70 });
  }
  for (let i = 110; i < 130; i++) {
    const c = base + 12 + (i - 110);
    out.push({ t: T0 + i * H, o: c - 1, h: c + 1, l: c - 2, c, v: 100, tbv: 60 });
  }
  return out;
}

test("migration 14: footprint and range tables on a v13 database", () => {
  const old = new Database(":memory:");
  migrate(old, 13);
  migrate(old);
  assert.equal(old.pragma("user_version", { simple: true }), SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 14);
  old.prepare("INSERT INTO range_events (lineage, box_id, seq, t, type, price, data, created_at) VALUES ('x', 1, 1, 1, 'box_formed', 1, '{}', 1)").run();
  assert.throws(() => old.prepare("INSERT INTO range_events (lineage, box_id, seq, t, type, price, data, created_at) VALUES ('x', 1, 1, 2, 'box_formed', 1, '{}', 1)").run(), /UNIQUE/);
});

test("live: advancing in two steps (a restart in between) stores exactly the events of one full replay, no duplicates", async () => {
  const c = series();
  store("ETH", "1h", "binance-futures", c);
  // only bars that ended more than a day before "now" are final in storage: first stop after 96 bars
  const now1 = (T0 + 96 * H + 86400) * 1000;
  const a = await advanceRange("ETH", "1h", { nowMs: now1, skipFetch: true });
  assert.equal(a.created, true);
  assert.equal(a.bars, 96);
  const now2 = (T0 + 130 * H + 86400) * 1000;
  const b = await advanceRange("ETH", "1h", { nowMs: now2, skipFetch: true });
  assert.equal(b.bars, 34);
  const again = await advanceRange("ETH", "1h", { nowMs: now2, skipFetch: true });
  assert.equal(again.bars, 0);
  const lin = currentLineage("ETH", "1h")!;
  const stored = readEvents(lin.lineage, { limit: 5000 }).reverse().map(({ createdAt: _c, ...e }) => e);
  const full = replay(c).events;
  assert.deepEqual(
    stored.map((e) => `${e.t}|${e.type}|${e.boxId}|${e.seq}|${e.model ?? ""}`),
    full.map((e) => `${e.t}|${e.type}|${e.boxId}|${e.seq}|${e.model ?? ""}`),
  );
  const v = verifyRange("ETH", "1h")!;
  assert.equal(v.from, T0 + 95 * H, "replays from the checkpoint written by the first step");
  assert.equal(v.bars, 34);
  assert.equal(v.mismatches.length, 0);
});

test("live: a new footprint epoch (archive back-fill finished) starts a fresh lineage; the old one is kept", async () => {
  store("BTC", "1h", "binance-futures", series());
  const now = (T0 + 130 * H + 86400) * 1000;
  const a = await advanceRange("BTC", "1h", { nowMs: now, skipFetch: true });
  assert.equal(a.created, true);
  assert.match(a.lineage, /\|e0$/);
  setState("range.fpEpoch", "1234");
  assert.equal(currentLineage("BTC", "1h"), null, "the old lineage no longer counts as current");
  const b = await advanceRange("BTC", "1h", { nowMs: now, skipFetch: true });
  assert.equal(b.created, true);
  assert.equal(b.bars, 130, "replayed from the start");
  assert.match(b.lineage, /\|e1234$/);
  assert.equal(currentLineage("BTC", "1h")!.lineage, b.lineage);
  assert.ok(readEvents(a.lineage, { limit: 5000 }).length > 0, "old events stay");
  assert.equal(currentLineage("ETH", "1h")?.dataVersion.includes("|e"), false, "coins without footprint are unaffected");
});

test("live: bars still within a day of now need a fresh primary fetch that closed after them", () => {
  const nowSec = T0 + 131 * H;
  assert.equal(closedAfter("ETH", "1h", T0 + 100 * H, nowSec, null).length, 6, "only bars ended a day ago");
  const fresh = { candles: series().slice(-30), source: "binance-futures" as const, fetchedAt: (T0 + 130 * H) * 1000 };
  assert.equal(closedAfter("ETH", "1h", T0 + 100 * H, nowSec, fresh).length, 29);
  assert.equal(closedAfter("ETH", "1h", T0 + 100 * H, nowSec, { ...fresh, source: "okx-swap" }).length, 6, "a fallback source is not fed to the engine");
});

const ev = (type: string, t: number, seq = 1) => ({ t, type: type as never, boxId: T0, seq, price: 1, data: { hi: 2, lo: 1, width: 1, detector: "R0", score: 80, forecastN: 10 } });

test("alerts: only chosen kinds, coins and periods; old (back-filled) events and seen ones are skipped", () => {
  const sec = 4 * H;
  const now = T0 + 10 * sec;
  const rounds = [
    { coin: "BTC", tf: "4h" as const, lineage: "L", events: [ev("box_formed", now - sec), ev("warn_up", now - sec, 2), ev("sweep_up", now - sec, 3), ev("break_up", now - 5 * sec, 4)] },
    { coin: "ETH", tf: "4h" as const, lineage: "M", events: [ev("box_formed", now - sec)] },
    { coin: "BTC", tf: "1h" as const, lineage: "N", events: [ev("box_formed", now - H)] },
  ];
  const cfg = { ...DEFAULT_RANGE_ALERT };
  const got = pickRangeAlerts(rounds, cfg, {}, now);
  assert.deepEqual(got.map((a) => `${a.coin}${a.tf}:${a.event.type}`), ["BTC4h:box_formed", "BTC4h:warn_up"]);
  assert.equal(pickRangeAlerts(rounds, cfg, { [got[0].key]: 1 }, now).length, 1);
  const mail = rangeAlertMailText(got, "http://1.2.3.4:3000");
  assert.match(mail.subject, /BTC 4 小时 新箱体形成、BTC 4 小时 方向倾向上破/);
  assert.match(mail.text, /不构成开仓信号/);
  assert.match(mail.text, /indicators\/range\?coin=BTC&tf=4h/);
  assert.throws(() => mergeRangeAlertConfig({ enabled: true, tfs: [] }, DEFAULT_RANGE_ALERT, { host: "h", user: "u", passEnc: "p", to: ["a@b.cc"] } as never), /至少选一个周期/);
});

test("collector: a bar contiguous with the stored one is valid; the first bar after a mid-bar start is partial", () => {
  const t = T0 + 200 * H;
  const bars = new Map();
  const seen = new Set<number>();
  // a stored bar ending with id 999 right before
  const prev = new Map();
  for (let id = 990; id <= 999; id++) addTrade(prev, { id, price: 100, qty: 1, ms: (t - 300) * 1000 + id, buyerMaker: false }, 5);
  storeFp("BTC", [...prev.values()], "ws", (b) => completeness(b, null));
  for (let id = 1000; id < 1010; id++) addTrade(bars, { id, price: 101 + (id % 3), qty: 0.5, ms: t * 1000 + id, buyerMaker: id % 2 === 0 }, 5, seen);
  const f = { coin: "BTC", width: 5, ws: null, bars, seen, storedLastId: 999, maxId: 1009, filling: null, fillStartedAt: null, timer: null, stopped: false, urlIndex: 0, startedAt: (t - 600) * 1000, status: {} };
  __feedForTest.finalize(f as never, (t + 306) * 1000);
  const row = readFpBars("BTC", t, t + 300)[0];
  assert.equal(row.status, "valid");
  assert.equal(row.n, 10);
  // next bar: ids 1012.. → 2 missing at the edge
  for (let id = 1012; id < 1015; id++) addTrade(bars, { id, price: 101, qty: 1, ms: (t + 300) * 1000 + id, buyerMaker: true }, 5, seen);
  __feedForTest.finalize(f as never, (t + 606) * 1000);
  assert.equal(readFpBars("BTC", t + 300, t + 600)[0].reason, "缺 2 条成交");
  // a feed that started inside a bar with nothing stored right before it
  const t2 = t + 3600;
  const b2 = new Map();
  addTrade(b2, { id: 5000, price: 100, qty: 1, ms: (t2 + 100) * 1000, buyerMaker: false }, 5);
  const g = { ...f, bars: b2, seen: new Set(), startedAt: (t2 + 90) * 1000 };
  __feedForTest.finalize(g as never, (t2 + 306) * 1000);
  assert.equal(readFpBars("BTC", t2, t2 + 300)[0].reason, "采集从这根中途开始");
  // the 1-hour bar holding a partial 5-minute part is partial (engine treats it as missing footprint)
  const fp = fpLookup("BTC", "1h", t, t + 3600)(t);
  assert.equal(fp?.status, "partial");
});

test("cleanup: footprint older than the keep window is deleted", () => {
  const before = getDb().prepare("SELECT COUNT(*) AS n FROM footprint_bars").get() as { n: number };
  assert.ok(before.n > 0);
  pruneFootprint(1, T0 + 400 * H);
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM footprint_bars").get() as { n: number }).n, 0);
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM footprint_rows").get() as { n: number }).n, 0);
});

test("archive back-fill: a day fully from the archive is done even with bars that failed reconciliation", async () => {
  const { dayNeedsArchive } = await import("../src/lib/server/rangejob.ts");
  const day = Math.floor((T0 + 1000 * H) / 86400) * 86400;
  const bar = (k: number): Fp5 => ({ t: day + k * 300, firstId: k * 10, lastId: k * 10 + 9, n: 10, buy: 5, sell: 5, gaps: 0, cells: new Map([[20, { buy: 5, sell: 5 }]]) });
  const all = Array.from({ length: 288 }, (_, k) => bar(k));
  storeFp("BTC", all.slice(0, 287), "archive", (_b, i) => (i === 3 ? { status: "partial", reason: "和 K 线对账不符", gaps: 0 } : { status: "valid", reason: null, gaps: 0 }));
  assert.equal(dayNeedsArchive("BTC", day), true, "one bar short");
  storeFp("BTC", all.slice(287), "ws", () => ({ status: "valid", reason: null, gaps: 0 }));
  assert.equal(dayNeedsArchive("BTC", day), true, "a live-collected bar still waits for the archive");
  storeFp("BTC", all.slice(287), "archive", () => ({ status: "valid", reason: null, gaps: 0 }));
  assert.equal(dayNeedsArchive("BTC", day), false, "the partial archive bar does not make the day download again");
});

test("reconcile: within the 3% tolerance a bar earlier marked as mismatched is valid again; beyond it stays partial", () => {
  const day = Math.floor((T0 + 2000 * H) / 86400) * 86400;
  const fp = (k: number): Fp5 => ({ t: day + k * 300, firstId: 9000 + k * 10, lastId: 9000 + k * 10 + 9, n: 10, buy: 50, sell: 50, gaps: 0, cells: new Map([[20, { buy: 50, sell: 50 }]]) });
  storeFp("BTC", [fp(0), fp(1)], "archive", () => ({ status: "partial", reason: "和 K 线对账不符：总量差 2.00%", gaps: 0 }));
  const k = (i: number, v: number): Candle => ({ t: day + i * 300, o: 1, h: 1, l: 1, c: 1, v, tbv: 50 });
  reconcile("BTC", [k(0, 102), k(1, 106)], 300, true);
  const [a, b] = readFpBars("BTC", day, day + 600);
  assert.equal(a.status, "valid", "2% off: back to valid");
  assert.equal(a.reason, null);
  assert.equal(b.status, "partial", "6% off: still partial");
  assert.match(b.reason ?? "", /总量差 5\.66%/);
});
