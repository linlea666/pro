// In-memory stand-in for cryptostrategyget.com, shaped like the responses recorded on 2026-11-14.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Collector } from "../src/collector.ts";
import { openDb, type Db } from "../src/db.ts";
import { EventStore } from "../src/events.ts";
import { Limiter } from "../src/limiter.ts";
import { setLogLevel } from "../src/log.ts";
import { PAGE_SIZE, PATHS, UpstreamError, type Call } from "../src/upstream.ts";

setLogLevel("error");

export type FakePos = { symbol: string; holdSide: "多" | "空"; total: number; openPriceAvg: number; leverage?: number };
export type FakeFill = { instId: string; side: "开多" | "开空" | "平多" | "平空"; size: number; priceAvg: number; ctimeFmt: number };
export type FakeClosed = {
  symbol: string;
  holdSide: "多" | "空";
  createTime: number;
  utimeFmt: number;
  openTotalPos: number;
  closeTotalPos?: number;
  openAvgPrice?: number;
  closeAvgPrice?: number;
  netProfit?: number;
  leverage?: number;
};

export class FakeUpstream {
  traders = [{ channelId: 10, name: "allincrypto 熬鹰资本 🇨🇳", status: 1 }];
  positions = new Map<string, FakePos[]>();
  ctime = new Map<string, number>();
  equity = 331357.83;
  /** Newest first, like the upstream. */
  fills = new Map<string, FakeFill[]>();
  history = new Map<string, FakeClosed[]>();
  calls: { path: string; page: number; id: string }[] = [];
  /** Return a failure instead: (path, page) => error or undefined. */
  failWith: ((path: string, page: number) => UpstreamError | undefined) | null = null;
  /** Lie about positionPage.total (to test incomplete snapshots). */
  totalOffset = 0;
  detailPageSize = PAGE_SIZE;

  setPositions(id: string, ctime: number, list: FakePos[]): void {
    this.positions.set(id, list);
    this.ctime.set(id, ctime);
  }

  addFill(id: string, f: FakeFill): void {
    const l = this.fills.get(id) ?? [];
    l.push(f);
    l.sort((a, b) => b.ctimeFmt - a.ctimeFmt);
    this.fills.set(id, l);
  }

  addClosed(id: string, c: FakeClosed): void {
    const l = this.history.get(id) ?? [];
    l.push(c);
    l.sort((a, b) => b.utimeFmt - a.utimeFmt);
    this.history.set(id, l);
  }

  count(path: string): number {
    return this.calls.filter((c) => c.path === path).length;
  }

  call: Call = async (p, body) => {
    const page = Number(body.pageNum ?? 1);
    const id = String(body.channelId ?? "");
    this.calls.push({ path: p, page, id });
    const err = this.failWith?.(p, page);
    if (err) throw err;
    const paged = <T>(all: T[], size = PAGE_SIZE) => {
      const list = all.slice((page - 1) * size, page * size);
      return { total: all.length, list, pageNum: page, pageSize: size, hasNextPage: page * size < all.length };
    };
    if (p === PATHS.traders) {
      return paged(
        this.traders.map((t) => ({
          ...t,
          headUrl: `https://img.example/${t.channelId}.png`,
          intro: "简介",
          key: `pf-${t.channelId}`,
          stats: { statPeriod: "30d", totalRate: 115.78, totalProfit: 978136.78, totalWinRate: 76.19, maxCancel: 48.83, tradeCount: 21, totalAssets: 331357.83, updateTime: 1794674384000 },
        })),
      );
    }
    if (p === PATHS.detail) {
      const all = (this.positions.get(id) ?? []).map((x) => ({
        symbol: x.symbol,
        holdSide: x.holdSide,
        leverage: x.leverage ?? 3,
        total: x.total,
        openPriceAvg: x.openPriceAvg,
        marginSize: (x.total * x.openPriceAvg) / (x.leverage ?? 3),
        positionValue: x.total * x.openPriceAvg,
        marketPrice: 0,
        unrealizedPL: 0,
        ctime: this.ctime.get(id),
      }));
      const pp = paged(all, this.detailPageSize);
      return { summary: { availableBalance: this.equity, positionCount: all.length, positionPage: { ...pp, total: pp.total + this.totalOffset } } };
    }
    if (p === PATHS.fills) {
      return paged(
        (this.fills.get(id) ?? []).map((f) => ({ ...f, posSide: f.side.endsWith("多") ? "LONG" : "SHORT", leverage: 0, orderId: Math.floor(Math.random() * 1e6) })),
      );
    }
    if (p === PATHS.history) {
      return paged(
        (this.history.get(id) ?? []).map((c) => ({
          leverage: 10,
          openAvgPrice: 100,
          closeAvgPrice: 110,
          netProfit: 1,
          closeTotalPos: c.openTotalPos,
          marginMode: "Cross",
          ...c,
        })),
      );
    }
    throw new UpstreamError("http", "unknown path", 404);
  };
}

export type Rig = { up: FakeUpstream; db: Db; events: EventStore; collector: Collector; clock: { t: number }; dir: string };

export function rig(start = 1794674000000, reuse?: { db: Db; up: FakeUpstream; clock: { t: number }; dir: string }): Rig {
  const dir = reuse?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  const db = reuse?.db ?? openDb(path.join(dir, "relay.db"));
  const up = reuse?.up ?? new FakeUpstream();
  const clock = reuse?.clock ?? { t: start };
  const events = new EventStore(db);
  const marks = { get: (s: string) => (s === "NVDAUSDT" ? 163.12 : 0) };
  const collector = new Collector({ db, call: up.call, limiter: new Limiter(1000), marks, events, now: () => clock.t, random: () => 0.5 });
  return { up, db, events, collector, clock, dir };
}

export type Ev = { seq: number; type: string; body: Record<string, unknown> };

export function eventsAfter(r: Rig, seq = 0): Ev[] {
  return r.events.after(seq, 10_000).map((e) => ({ seq: e.seq, type: e.type, body: JSON.parse(e.body) }));
}

/** Advance the fake clock in steps, running due jobs at each. */
export async function advance(r: Rig, ms: number, stepMs = 1000): Promise<void> {
  const end = r.clock.t + ms;
  while (r.clock.t < end) {
    r.clock.t = Math.min(end, r.clock.t + stepMs);
    await r.collector.step();
  }
}
