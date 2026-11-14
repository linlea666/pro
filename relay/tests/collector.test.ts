import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, eventsAfter, rig, type Ev } from "./fake.ts";
import { PATHS, UpstreamError } from "../src/upstream.ts";

const T0 = 1794674000000;

function snaps(evs: Ev[]) {
  return evs.filter((e) => e.type === "snapshot").map((e) => e.body as { taken_at_ms: number; positions: { position_id: string; opened_ms: number; size: number; mark_px: number; upl: number }[] });
}

async function boot(r: ReturnType<typeof rig>, ids = ["10"]) {
  r.collector.setSubscriptions(ids);
  await r.collector.step(); // catalog
  await r.collector.step(); // boot
}

test("启动：已有持仓往回翻成交找到开仓时间；历史仓位复用同一个 position_id（§5.1 验收向量）", async () => {
  const r = rig(T0);
  const { up } = r;
  // ZEC short and ETH short open now; SKHYNIX long was opened and closed before
  up.addFill("10", { instId: "SKHYNIXUSDT", side: "开多", size: 5, priceAvg: 1, ctimeFmt: 1794183274506 });
  up.addFill("10", { instId: "SKHYNIXUSDT", side: "平多", size: 5, priceAvg: 1, ctimeFmt: 1794200000000 });
  up.addFill("10", { instId: "ETHUSDT", side: "开空", size: 10, priceAvg: 1, ctimeFmt: 1794321533434 });
  up.addFill("10", { instId: "ZECUSDT", side: "开空", size: 200, priceAvg: 1, ctimeFmt: 1794382082050 });
  up.addFill("10", { instId: "ZECUSDT", side: "开空", size: 199.789, priceAvg: 1, ctimeFmt: 1794382090000 });
  // plenty of unrelated fills so the opening ones are a few pages back
  for (let i = 0; i < 120; i++) {
    up.addFill("10", { instId: "BTCUSDT", side: i % 2 ? "平多" : "开多", size: 1, priceAvg: 1, ctimeFmt: 1794500000000 + i * 1000 });
  }
  up.addClosed("10", { symbol: "SKHYNIXUSDT", holdSide: "多", createTime: 1794183274505, utimeFmt: 1794200000001, openTotalPos: 5 });
  up.setPositions("10", T0 - 20_000, [
    { symbol: "ZECUSDT", holdSide: "空", total: 399.789, openPriceAvg: 1000.32541836, leverage: 10 },
    { symbol: "ETHUSDT", holdSide: "空", total: 10, openPriceAvg: 3000 },
  ]);
  await boot(r);
  const s = snaps(eventsAfter(r));
  assert.equal(s.length, 1);
  const ids = s[0].positions.map((p) => p.position_id).sort();
  assert.deepEqual(ids, ["10-ETHUSDT-short-1794321533434", "10-ZECUSDT-short-1794382082050"]);
  assert.equal(s[0].taken_at_ms, T0 - 20_000);

  // history backfill: the old SKHYNIX record matches nothing in the ledger (closed before we started) → createTime
  await advance(r, 2000);
  let closed = r.collector.closedPositions("10", 100, 0);
  assert.equal(closed[0].position_id, "10-SKHYNIXUSDT-long-1794183274505");

  // ETH closes now: the history record (createTime 1 ms before the fill) gets the ledger's id and opened_ms
  up.addFill("10", { instId: "ETHUSDT", side: "平空", size: 10, priceAvg: 1, ctimeFmt: T0 + 3000 });
  up.setPositions("10", T0 + 40_000, [{ symbol: "ZECUSDT", holdSide: "空", total: 399.789, openPriceAvg: 1000.32541836, leverage: 10 }]);
  up.addClosed("10", { symbol: "ETHUSDT", holdSide: "空", createTime: 1794321533433, utimeFmt: T0 + 3001, openTotalPos: 10 });
  await advance(r, 60_000);
  closed = r.collector.closedPositions("10", 100, 0);
  const eth = closed.find((c) => c.symbol === "ETHUSDT")!;
  assert.equal(eth.position_id, "10-ETHUSDT-short-1794321533434");
  assert.equal(eth.opened_ms, 1794321533434);
  const last = snaps(eventsAfter(r)).at(-1)!;
  assert.deepEqual(last.positions.map((p) => p.position_id), ["10-ZECUSDT-short-1794382082050"]);
});

test("实时：开仓 → 加仓 → 全平，热档追快照、每份快照的 position_id 不变", async () => {
  const r = rig(T0);
  const { up } = r;
  up.addFill("10", { instId: "NVDAUSDT", side: "开空", size: 1, priceAvg: 1, ctimeFmt: T0 - 86_400_000 * 3 });
  up.addFill("10", { instId: "NVDAUSDT", side: "平空", size: 1, priceAvg: 1, ctimeFmt: T0 - 86_400_000 * 2 });
  up.setPositions("10", T0 - 30_000, []);
  await boot(r);
  assert.equal(r.collector.tierOf((r.collector as any).traders.get("10")), "cold");
  const base = r.events.maxSeq();

  // open NVDA long; the upstream snapshot only catches up 50 s later
  r.clock.t += 1000;
  up.addFill("10", { instId: "NVDAUSDT", side: "开多", size: 3000, priceAvg: 162, ctimeFmt: r.clock.t });
  const openTs = r.clock.t;
  const before = up.count(PATHS.detail);
  await advance(r, 40_000);
  // cold: fills every 30 s finds it; then the detail every 5 s (cold detail alone would be every 60 s)
  assert.equal(r.collector.tierOf((r.collector as any).traders.get("10")), "hot");
  assert.ok(up.count(PATHS.detail) - before >= 2, "detail every 5 s while chasing");
  up.setPositions("10", openTs + 50_000, [{ symbol: "NVDAUSDT", holdSide: "多", total: 3000, openPriceAvg: 162 }]);
  await advance(r, 20_000);
  let s = snaps(eventsAfter(r, base));
  const opened = s.find((x) => x.positions.length)!;
  assert.equal(opened.positions[0].position_id, `10-NVDAUSDT-long-${openTs}`);
  assert.equal(opened.positions[0].mark_px, 163.12);
  assert.equal(opened.positions[0].upl, 3360);

  // add, then close everything
  up.addFill("10", { instId: "NVDAUSDT", side: "开多", size: 206.99, priceAvg: 165, ctimeFmt: r.clock.t });
  up.setPositions("10", r.clock.t + 10_000, [{ symbol: "NVDAUSDT", holdSide: "多", total: 3206.99, openPriceAvg: 162.2 }]);
  await advance(r, 30_000);
  up.addFill("10", { instId: "NVDAUSDT", side: "平多", size: 3206.99, priceAvg: 170, ctimeFmt: r.clock.t });
  up.setPositions("10", r.clock.t + 10_000, []);
  await advance(r, 30_000);
  s = snaps(eventsAfter(r, base));
  const withPos = s.filter((x) => x.positions.length);
  assert.ok(withPos.length >= 2);
  assert.ok(withPos.every((x) => x.positions[0].position_id === `10-NVDAUSDT-long-${openTs}`));
  assert.equal(s.at(-1)!.positions.length, 0);
  for (let i = 1; i < s.length; i++) assert.ok(s[i].taken_at_ms > s[i - 1].taken_at_ms, "taken_at_ms increases");
  // the close starts the history chase: +30 s, then every minute
  const h0 = up.count(PATHS.history);
  await advance(r, 100_000);
  assert.ok(up.count(PATHS.history) - h0 >= 2);
});

test("快照：同一 ctime 不重复发，90 秒没变化也发一次", async () => {
  const r = rig(T0);
  r.up.setPositions("10", T0 - 10_000, [{ symbol: "BTCUSDT", holdSide: "多", total: 1, openPriceAvg: 70000 }]);
  r.up.addFill("10", { instId: "BTCUSDT", side: "开多", size: 1, priceAvg: 70000, ctimeFmt: T0 - 3600_000 });
  await boot(r);
  assert.equal(snaps(eventsAfter(r)).length, 1);
  await advance(r, 80_000);
  assert.equal(snaps(eventsAfter(r)).length, 1, "unchanged ctime within 90 s");
  await advance(r, 40_000);
  const s = snaps(eventsAfter(r));
  assert.equal(s.length, 2, "re-sent after 90 s");
  assert.equal(s[1].taken_at_ms, T0 - 10_000);
});

test("拉不全不发：翻页失败、条数对不上", async () => {
  const r = rig(T0);
  const list = Array.from({ length: 12 }, (_, i) => ({ symbol: `C${i}USDT`, holdSide: "多" as const, total: 1, openPriceAvg: 1 }));
  r.up.detailPageSize = 10;
  r.up.setPositions("10", T0 - 10_000, list);
  r.up.failWith = (p, page) => (p === PATHS.detail && page === 2 ? new UpstreamError("http", "HTTP 502", 502) : undefined);
  await boot(r);
  assert.equal(snaps(eventsAfter(r)).length, 0);
  r.up.failWith = null;
  r.up.totalOffset = 1;
  await advance(r, 15_000);
  assert.equal(snaps(eventsAfter(r)).length, 0);
  r.up.totalOffset = 0;
  await advance(r, 70_000);
  const s = snaps(eventsAfter(r));
  assert.equal(s.length, 1);
  assert.equal(s[0].positions.length, 12);
});

test("健康：连续失败 2 分钟 backoff、10 分钟 down，恢复后 ok", async () => {
  const r = rig(T0);
  r.up.setPositions("10", T0 - 10_000, []);
  await boot(r);
  r.up.failWith = (p) => (p === PATHS.traders ? undefined : new UpstreamError("challenge", "返回了 HTML", 403));
  await advance(r, 11 * 60_000, 5000);
  const states = eventsAfter(r).filter((e) => e.type === "health").map((e) => e.body.state);
  assert.deepEqual(states, ["backoff", "down"]);
  r.up.failWith = null;
  await advance(r, 3 * 60_000, 5000);
  const all = eventsAfter(r).filter((e) => e.type === "health");
  assert.equal(all.at(-1)!.body.state, "ok");
  assert.equal(all.at(-1)!.body.trader_id, "10");
});

test("找不到开仓成交：用首次看到的快照时间；只订阅的交易员才采集", async () => {
  const r = rig(T0);
  r.up.traders.push({ channelId: 68, name: "另一个", status: 1 });
  r.up.setPositions("10", T0 - 5000, [{ symbol: "SOLUSDT", holdSide: "空", total: 50, openPriceAvg: 150 }]);
  await boot(r);
  const s = snaps(eventsAfter(r));
  assert.equal(s[0].positions[0].opened_ms, T0 - 5000);
  assert.equal(s[0].positions[0].position_id, `10-SOLUSDT-short-${T0 - 5000}`);
  assert.ok(r.up.calls.every((c) => c.id === "" || c.id === "10"));
});

test("重启：订阅、台账、事件序号都在，之后接着发", async () => {
  const r = rig(T0);
  r.up.setPositions("10", T0 - 5000, [{ symbol: "BTCUSDT", holdSide: "多", total: 1, openPriceAvg: 70000 }]);
  r.up.addFill("10", { instId: "BTCUSDT", side: "开多", size: 1, priceAvg: 70000, ctimeFmt: T0 - 600_000 });
  await boot(r);
  await advance(r, 5000);
  const seq = r.events.maxSeq();
  r.collector.stop();

  const r2 = rig(T0, { db: r.db, up: r.up, clock: r.clock, dir: r.dir });
  assert.deepEqual(r2.collector.tracking(), ["10"]);
  r2.clock.t += 100_000;
  r2.up.setPositions("10", r2.clock.t - 5000, [{ symbol: "BTCUSDT", holdSide: "多", total: 1, openPriceAvg: 70000 }]);
  await r2.collector.step();
  await r2.collector.step();
  const s = snaps(eventsAfter(r2, seq));
  assert.equal(s.length, 1);
  assert.ok(r2.events.maxSeq() > seq);
  assert.equal(s[0].positions[0].position_id, `10-BTCUSDT-long-${T0 - 600_000}`);
});
