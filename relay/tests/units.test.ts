import { test } from "node:test";
import assert from "node:assert/strict";
import { parseListen, loadConfig } from "../src/config.ts";
import { Limiter } from "../src/limiter.ts";
import { parseMarks } from "../src/marks.ts";
import { signatureHeader, signBody, verifySignature } from "../src/sign.ts";
import { buildSnapshot, emptyTakenAt, shouldEmit, upl } from "../src/snapshot.ts";
import { newRound, posKey } from "../src/ledger.ts";
import { makeCall, parseDetailPage, parseFillPage, parseHistoryPage, parseTraderPage, UpstreamError } from "../src/upstream.ts";

// ---------------------------------------------------------------- §3.2 signatures

test("签名：协议测试向量", () => {
  assert.equal(signBody("test-secret", 1700000000, '{"a":1}'), "8cb2c3355fca388e9ac2caec004f4d5d7045d74937ab5faad61dc11682247a9f");
});

test("签名：正确、错误、过期", () => {
  const secret = Buffer.from("x".repeat(40));
  const body = Buffer.from('{"after_seq":0}');
  const h = signatureHeader(secret, 1794674827, body);
  assert.ok(verifySignature(secret, body, h, 1794674827));
  assert.ok(verifySignature(secret, body, h, 1794674827 + 300));
  assert.ok(!verifySignature(secret, body, h, 1794674827 + 301));
  assert.ok(!verifySignature(secret, body, h, 1794674827 - 301));
  assert.ok(!verifySignature(secret, Buffer.from('{"after_seq":1}'), h, 1794674827));
  assert.ok(!verifySignature(Buffer.from("y".repeat(40)), body, h, 1794674827));
  assert.ok(!verifySignature(secret, body, undefined, 1794674827));
  assert.ok(!verifySignature(secret, body, "t=abc,v1=00", 1794674827));
  assert.ok(!verifySignature(secret, body, h.replace(/v1=../, "v1=zz"), 1794674827));
});

test("配置：监听地址与密钥长度", () => {
  assert.deepEqual(parseListen("127.0.0.1:7600"), { host: "127.0.0.1", port: 7600 });
  assert.deepEqual(parseListen("[::]:7600"), { host: "::", port: 7600 });
  assert.throws(() => parseListen("7600"));
  assert.throws(() => loadConfig({ RELAY_SECRET: "short" }));
  const c = loadConfig({ RELAY_SECRET: "a".repeat(32), RELAY_ALLOW_IPS: "1.2.3.4, 5.6.7.8" });
  assert.deepEqual(c.allowIps, ["1.2.3.4", "5.6.7.8"]);
  assert.equal(c.maxRps, 3);
});

// ---------------------------------------------------------------- §2 upstream parsing

test("上游：信封失败、HTML 挑战页、429 都算失败", async () => {
  const fake = (status: number, text: string, type = "application/json") =>
    (async () => new Response(text, { status, headers: { "content-type": type } })) as unknown as typeof fetch;
  await assert.rejects(makeCall("https://x", 1000, fake(200, '{"ok":false,"code":"501","msg":"Parameter missing"}'))("/p", {}), (e: UpstreamError) => e.kind === "envelope");
  await assert.rejects(makeCall("https://x", 1000, fake(403, "<!DOCTYPE html><title>Just a moment...</title>", "text/html"))("/p", {}), (e: UpstreamError) => e.kind === "challenge");
  await assert.rejects(makeCall("https://x", 1000, fake(429, "{}"))("/p", {}), (e: UpstreamError) => e.kind === "rate");
  await assert.rejects(makeCall("https://x", 1000, fake(502, "{}"))("/p", {}), (e: UpstreamError) => e.kind === "http");
  const data = await makeCall("https://x", 1000, fake(200, '{"ok":true,"code":"200","msg":"请求成功","data":{"a":1}}'))("/p", {});
  assert.deepEqual(data, { a: 1 });
});

test("上游：持仓页按实测样例解析，非法字段整页失败", () => {
  const pos = {
    symbol: "NVDAUSDT", holdSide: "多", leverage: 3, total: 3206.99, marginSize: 173978.13304076, openPriceAvg: 162.74899489,
    marketPrice: 0, unrealizedPL: 0, positionValue: 521934.39912228, ctime: 1794674768000,
  };
  const page = (list: unknown[]) => ({ summary: { availableBalance: 331357.83, positionPage: { total: list.length, list, hasNextPage: false } } });
  const d = parseDetailPage(page([pos]));
  assert.equal(d.equity, 331357.83);
  assert.deepEqual(d.positions[0], {
    symbol: "NVDAUSDT", side: "long", lever: 3, size: 3206.99, entry_px: 162.74899489, margin: 173978.13304076,
    notional: 521934.39912228, margin_mode: "cross", ctime: 1794674768000,
  });
  assert.throws(() => parseDetailPage(page([{ ...pos, total: 0 }])));
  assert.throws(() => parseDetailPage(page([{ ...pos, openPriceAvg: -1 }])));
  assert.throws(() => parseDetailPage(page([{ ...pos, holdSide: "long" }])));
  assert.throws(() => parseDetailPage(page([{ ...pos, symbol: "BTC USDT" }])));
  assert.equal(parseDetailPage(page([{ ...pos, symbol: "btc-usdt" }])).positions[0].symbol, "BTCUSDT");
  assert.equal(parseDetailPage(page([])).positions.length, 0);
});

test("上游：成交、历史、目录", () => {
  const f = parseFillPage({
    total: 2145, hasNextPage: true,
    list: [{ instId: "ZECUSDT", side: "开空", posSide: "SHORT", size: 57.165, priceAvg: 874.628, ctimeFmt: 1794678384171, orderId: 265516, leverage: 0 }],
  });
  assert.deepEqual(f.items[0], { symbol: "ZECUSDT", side: "short", action: "open", ts: 1794678384171, size: 57.165, price: 874.628 });
  assert.equal(f.hasNext, true);
  assert.throws(() => parseFillPage({ total: 1, list: [{ instId: "ZECUSDT", side: "开空", posSide: "LONG", size: 1, priceAvg: 1, ctimeFmt: 1 }] }));
  assert.throws(() => parseFillPage({ total: 1, list: [{ instId: "ZECUSDT", side: "加仓", size: 1, priceAvg: 1, ctimeFmt: 1 }] }));

  const h = parseHistoryPage({
    total: 176, hasNextPage: true,
    list: [{ symbol: "ZECUSDT", holdSide: "空", leverage: 10, netProfit: 32947.59947097, openAvgPrice: 1000.32541836, closeAvgPrice: 917.8120394,
      openTotalPos: 399.789, closeTotalPos: 399.789, createTime: 1794382082050, marginMode: "Cross", utimeFmt: 1794549843678 }],
  });
  assert.equal(h.items[0].create_ms, 1794382082050);
  assert.equal(h.items[0].side, "short");

  const t = parseTraderPage({ total: 1, hasNextPage: false, list: [{ channelId: 10, name: "熬鹰", headUrl: "u", intro: "i", key: "5075281354358777856", status: 1,
    stats: { statPeriod: "30d", totalRate: 115.78, totalProfit: 978136.78, totalWinRate: 76.19, maxCancel: 48.83, tradeCount: 21, totalAssets: 331357.83, updateTime: 1794674384000 } }] });
  assert.equal(t.items[0].trader_id, "10");
  assert.deepEqual(t.items[0].stats, { period: "30d", roi: 115.78, pnl: 978136.78, win_rate: 76.19, max_drawdown: 48.83, trades: 21, equity: 331357.83, updated_ms: 1794674384000 });
});

test("标记价：解析 premiumIndex", () => {
  const m = parseMarks([{ symbol: "BTCUSDT", markPrice: "70000.1" }, { symbol: "X", markPrice: "0" }, {}]);
  assert.equal(m.get("BTCUSDT"), 70000.1);
  assert.equal(m.has("X"), false);
});

// ---------------------------------------------------------------- snapshot rules

test("快照：浮盈按多空计算，拿不到标记价填 0", () => {
  assert.equal(upl("long", 162.74899489, 163.12, 3206.99), 1189.80967772);
  assert.equal(upl("short", 100, 90, 2), 20);
  assert.equal(upl("long", 100, 0, 2), 0);
});

test("快照：同一 position_id 出现两次就不发", () => {
  const r = newRound("10", "BTCUSDT", "long", 1, 1, 1, "fill");
  const p = { symbol: "BTCUSDT", side: "long" as const, lever: 3, size: 1, entry_px: 1, margin: 1, notional: 1, margin_mode: "cross" as const, ctime: 5 };
  const owners = new Map([[posKey("BTCUSDT", "long"), r]]);
  assert.equal(typeof buildSnapshot("10", 5, 15000, 0, [p, { ...p, margin_mode: "isolated" }], owners, () => 0), "string");
  const ok = buildSnapshot("10", 5, 15000, 0, [p], owners, () => 0);
  assert.ok(typeof ok !== "string" && ok.interval_ms === 60000 && ok.complete === true);
});

test("快照：发送规则（更新的、90 秒心跳、空仓估算时间）", () => {
  assert.ok(shouldEmit(null, 1, false, 0));
  const prev = { taken_ms: 1000, sent_ms: 0, estimated: false };
  assert.ok(shouldEmit(prev, 1001, false, 1));
  assert.ok(!shouldEmit(prev, 1000, false, 89_999));
  assert.ok(shouldEmit(prev, 1000, false, 90_000));
  assert.ok(!shouldEmit(prev, 999, false, 200_000));
  assert.ok(shouldEmit({ ...prev, estimated: true }, 999, false, 1));
  // empty right after a real snapshot: strictly newer; empty after empty: on a one-minute grid
  assert.equal(emptyTakenAt(prev, 50_000), 1001);
  const e = { taken_ms: 60_000, sent_ms: 0, estimated: true };
  assert.equal(emptyTakenAt(e, 150_000), 60_000);
  assert.equal(emptyTakenAt(e, 200_000), 120_000);
});

// ---------------------------------------------------------------- limiter

test("限速：按优先级出队，间隔不小于 1/rps", async () => {
  const lim = new Limiter(20);
  const order: string[] = [];
  const t0 = Date.now();
  const all = [
    lim.acquire(5).then(() => order.push("catalog")),
    lim.acquire(3).then(() => order.push("cold")),
    lim.acquire(1).then(() => order.push("hot")),
    lim.acquire(3).then(() => order.push("cold2")),
  ];
  await Promise.all(all);
  // the first acquire goes immediately, then the rest by priority
  assert.deepEqual(order, ["catalog", "hot", "cold", "cold2"]);
  assert.ok(Date.now() - t0 >= 140, `took ${Date.now() - t0}ms`);
});
