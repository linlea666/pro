import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eventsAfter, rig } from "./fake.ts";
import { StreamHub } from "../src/events.ts";
import { createServer, makeHandler } from "../src/server.ts";
import { signatureHeader } from "../src/sign.ts";

const T0 = 1794674000000;
const SECRET = Buffer.from("k".repeat(48));

async function start(allowIps: string[] = []) {
  const r = rig(T0);
  r.up.setPositions("10", T0 - 20_000, [{ symbol: "NVDAUSDT", holdSide: "多", total: 3206.99, openPriceAvg: 162.74899489 }]);
  r.up.addFill("10", { instId: "NVDAUSDT", side: "开多", size: 3206.99, priceAvg: 162.7, ctimeFmt: 1794595908267 });
  r.up.addClosed("10", { symbol: "ZECUSDT", holdSide: "空", createTime: 1794382082050, utimeFmt: 1794549843678, openTotalPos: 399.789 });
  r.up.addClosed("10", { symbol: "BTCUSDT", holdSide: "多", createTime: 1794549671932, utimeFmt: 1794577130608, openTotalPos: 14.837 });
  const hub = new StreamHub(r.events, () => ({ tracking: r.collector.tracking().length, upstream_ok_ms: r.collector.upstreamOkMs }), 200);
  // signatures use wall-clock time; the collector keeps its fake clock
  const server = createServer(makeHandler({ cfg: { secret: SECRET, allowIps, trustProxy: false }, db: r.db, collector: r.collector, hub, version: "test" }), "", "");
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const port = (server.address() as AddressInfo).port;
  return { r, hub, server, port };
}

type Resp = { status: number; json: any };

function post(port: number, path: string, body: unknown, opts: { secret?: Buffer; t?: number; raw?: string } = {}): Promise<Resp> {
  const text = opts.raw ?? JSON.stringify(body);
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", "X-Relay-Signature": signatureHeader(opts.secret ?? SECRET, t, text) } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode!, json: data ? JSON.parse(data) : null }));
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

type Frame = { id?: number; event: string; data: any };

/** Open /v1/stream; frames are collected as they arrive. */
function stream(port: number, afterSeq: number) {
  const text = JSON.stringify({ after_seq: afterSeq });
  const frames: Frame[] = [];
  let closed = false;
  let buf = "";
  const req = http.request({
    host: "127.0.0.1", port, path: "/v1/stream", method: "POST",
    headers: { "Content-Type": "application/json", "X-Relay-Signature": signatureHeader(SECRET, Math.floor(Date.now() / 1000), text) },
  });
  const ready = new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
  ready.then((res) => {
    res.setEncoding("utf8");
    res.on("data", (c: string) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const f: Frame = { event: "", data: null };
        for (const line of block.split("\n")) {
          const [k, ...rest] = line.split(": ");
          const v = rest.join(": ");
          if (k === "id") f.id = Number(v);
          if (k === "event") f.event = v;
          if (k === "data") f.data = JSON.parse(v);
        }
        frames.push(f);
      }
    });
    res.on("close", () => (closed = true));
  });
  req.on("error", () => (closed = true));
  req.end(text);
  return { frames, ready, isClosed: () => closed, abort: () => req.destroy() };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(10);
  }
}

test("接口：签名、meta、目录、订阅、快照、历史仓位", async () => {
  const { r, server, port } = await start();
  try {
    assert.equal((await post(port, "/v1/meta", {}, { secret: Buffer.from("w".repeat(48)) })).status, 401);
    const old = await post(port, "/v1/meta", {}, { t: Math.floor(Date.now() / 1000) - 301 });
    assert.equal(old.status, 401);
    assert.equal(old.json.error.code, "bad_signature");
    assert.equal((await post(port, "/v1/meta", null, { raw: "{bad" })).json.error.code, "bad_request");
    assert.equal((await post(port, "/v1/nope", {})).status, 404);

    const meta = await post(port, "/v1/meta", {});
    assert.deepEqual(meta.json, { ok: true, data: { protocol: "kolcue-relay/1", provider: "csg-binance", version: "test" } });

    await r.collector.step(); // catalog, before anything is subscribed
    const list = await post(port, "/v1/traders/list", { page: 1, page_size: 50, query: "熬鹰" });
    assert.equal(list.json.data.total, 1);
    const item = list.json.data.items[0];
    assert.equal(item.trader_id, "10");
    assert.equal(item.active, true);
    assert.equal(item.upstream_stats.roi, 115.78);
    assert.equal((await post(port, "/v1/traders/list", { page_size: 101 })).status, 400);
    assert.equal((await post(port, "/v1/traders/list", { query: "没有这个人" })).json.data.total, 0);

    // preview without a local snapshot fetches the upstream once and stores nothing
    const get = await post(port, "/v1/traders/get", { trader_id: "10" });
    assert.equal(get.json.data.trader.name, "allincrypto 熬鹰资本 🇨🇳");
    assert.equal(get.json.data.snapshot.positions[0].symbol, "NVDAUSDT");
    assert.equal(eventsAfter(r).length, 0);
    assert.equal((await post(port, "/v1/traders/get", { trader_id: "999" })).status, 404);

    const sub = await post(port, "/v1/subscriptions/set", { trader_ids: ["10", "777"] });
    assert.deepEqual(sub.json.data, { tracking: ["10", "777"] });
    await r.collector.step(); // boot 10 (777 is not in the catalog: recorded, not collected)
    assert.ok(r.up.calls.every((c) => c.id !== "777"));
    await r.collector.step(); // history backfill

    const snaps = await post(port, "/v1/snapshots", { trader_ids: [] });
    assert.equal(snaps.json.data.length, 1);
    const p = snaps.json.data[0].positions[0];
    assert.equal(p.position_id, "10-NVDAUSDT-long-1794595908267");
    assert.equal(p.opened_ms, 1794595908267);
    assert.equal(p.mark_px, 163.12);
    assert.equal(snaps.json.data[0].taken_at_ms, T0 - 20_000);

    const closed = await post(port, "/v1/positions/closed", { trader_id: "10", limit: 1, before_ms: 0 });
    assert.equal(closed.json.data.length, 1);
    assert.equal(closed.json.data[0].symbol, "BTCUSDT");
    const page2 = await post(port, "/v1/positions/closed", { trader_id: "10", limit: 10, before_ms: closed.json.data[0].closed_ms });
    assert.deepEqual(page2.json.data.map((c: any) => c.position_id), ["10-ZECUSDT-short-1794382082050"]);
    assert.equal(page2.json.data[0].pnl, 1);
    assert.equal((await post(port, "/v1/positions/closed", { trader_id: "10", limit: 1001 })).status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("IP 白名单", async () => {
  const { server, port } = await start(["10.9.9.9"]);
  try {
    const res = await post(port, "/v1/meta", {});
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "forbidden_ip");
  } finally {
    server.close();
  }
});

test("事件流：只发新事件、按 seq 续传、过旧收到 reset、ping、新连接关掉旧连接", async () => {
  const { r, hub, server, port } = await start();
  try {
    // two events before anyone connects
    r.events.append("health", "10", { trader_id: "10", state: "backoff", error: "x" }, Date.now());
    r.events.append("health", "10", { trader_id: "10", state: "ok", error: "" }, Date.now());
    const s1 = stream(port, 0);
    await s1.ready;
    await until(() => hub.active);
    r.events.append("health", "10", { trader_id: "10", state: "down", error: "y" }, Date.now());
    r.events.notify();
    await until(() => s1.frames.some((f) => f.event === "health"));
    assert.deepEqual(s1.frames.filter((f) => f.event === "health").map((f) => f.id), [3]);
    await until(() => s1.frames.some((f) => f.event === "ping"));
    const ping = s1.frames.find((f) => f.event === "ping")!;
    assert.equal(ping.id, undefined);
    assert.ok("tracking" in ping.data && "upstream_ok_ms" in ping.data);

    // a second stream replays seq > 1 and closes the first
    const s2 = stream(port, 1);
    await until(() => s1.isClosed());
    await until(() => s2.frames.filter((f) => f.event === "health").length === 2);
    assert.deepEqual(s2.frames.filter((f) => f.event === "health").map((f) => f.id), [2, 3]);

    // events pruned past after_seq → reset, then live from now
    r.db.prepare("DELETE FROM events WHERE seq <= 2").run();
    const s3 = stream(port, 1);
    await until(() => s3.frames.length > 0);
    assert.equal(s3.frames[0].event, "reset");
    assert.deepEqual(s3.frames[0].data, {});
    r.events.append("health", "10", { trader_id: "10", state: "ok", error: "" }, Date.now());
    r.events.notify();
    await until(() => s3.frames.some((f) => f.id === 4));
    assert.ok(!s3.frames.some((f) => f.id === 3));
    // a seq this database never issued is a reset too
    const s4 = stream(port, 999);
    await until(() => s4.frames.length > 0);
    assert.equal(s4.frames[0].event, "reset");
    s4.abort();
  } finally {
    hub.closeAll();
    server.closeAllConnections();
    server.close();
  }
});
