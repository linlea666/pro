// Upstream collection (spec §4, §5): tiered polling per subscribed trader, the position ledger, snapshot events
// and per-trader health. Each trader runs one job at a time (so its ledger is never updated concurrently); all
// traders share the global rate limiter.
import type { Db } from "./db.ts";
import type { EventStore } from "./events.ts";
import { PRI, type Limiter } from "./limiter.ts";
import * as L from "./ledger.ts";
import { errText, log } from "./log.ts";
import type { Marks } from "./marks.ts";
import * as S from "./snapshot.ts";
import {
  detailBody,
  pagedBody,
  parseDetailPage,
  parseFillPage,
  parseHistoryPage,
  parseTraderPage,
  PATHS,
  traderListBody,
  UpstreamError,
  type Call,
  type Fill,
  type TraderRow,
  type UpClosed,
  type UpPosition,
} from "./upstream.ts";

export type Tier = "hot" | "normal" | "cold";
export const TIERS: Record<Tier, { fills: number; detail: number; pri: number }> = {
  hot: { fills: 5_000, detail: 15_000, pri: PRI.hot },
  normal: { fills: 15_000, detail: 30_000, pri: PRI.normal },
  cold: { fills: 30_000, detail: 60_000, pri: PRI.cold },
};
export const HOT_MS = 30 * 60_000;
export const COLD_IDLE_MS = 24 * 3600_000;
/** After a new fill: detail every 5 s until a snapshot newer than the fill arrives, at most 90 s. */
export const CHASE_EVERY_MS = 5_000;
export const CHASE_MAX_MS = 90_000;
/** History: every 10 min; after a closing fill at +30 s, then every minute for 5 min until the close shows up. */
export const HISTORY_MS = 10 * 60_000;
export const HIST_FIRST_MS = 30_000;
export const HIST_EVERY_MS = 60_000;
export const HIST_CHASE_MS = 5 * 60_000;
export const CATALOG_MS = 30 * 60_000;
export const INACTIVE_MS = 24 * 3600_000;
export const BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
export const HEALTH_BACKOFF_MS = 2 * 60_000;
export const HEALTH_DOWN_MS = 10 * 60_000;
/** Pages of fills walked back to find where a round started (§5.1 rule 4), or to catch up after downtime. */
export const SEARCH_PAGES = 20;
export const CATCHUP_PAGES = 20;
const HISTORY_CATCHUP_PAGES = 10;
const BACKFILL_PAGES_PER_RUN = 5;
const MAX_DETAIL_PAGES = 20;
/** Closed rounds kept in memory for matching history records and finding round boundaries. */
const RECENT_ROUNDS_MS = 7 * 24 * 3600_000;
const KEEP_FILLS_MS = 30 * 24 * 3600_000;
const KEEP_ROUNDS_MS = 90 * 24 * 3600_000;
const TICK_MS = 250;
const LATENCY_LOG_MS = 10 * 60_000;

type JobKind = "boot" | "fills" | "detail" | "history";
type Job = { nextAt: number; fails: number; failSince: number; error: string };
type HealthState = "ok" | "backoff" | "down";

type TraderState = {
  id: string;
  booted: boolean;
  running: boolean;
  removed: boolean;
  synced: boolean;
  historyDone: boolean;
  histPage: number;
  lastNewFillMs: number;
  lastFillTs: number;
  hasPositions: boolean;
  lastCtime: number;
  chase: { fillTs: number; until: number } | null;
  histChase: { keys: Map<string, number>; until: number } | null;
  pendingLatency: { fillTs: number; foundAt: number }[];
  jobs: Record<JobKind, Job>;
  health: HealthState;
};

export type DetailResult = { equity: number; positions: UpPosition[]; ctime: number | null };

export type CollectorOpts = {
  db: Db;
  call: Call;
  limiter: Limiter;
  marks: Pick<Marks, "get">;
  events: EventStore;
  now?: () => number;
  random?: () => number;
};

type RoundRow = Omit<L.Round, "open"> & { open: number };

function newJob(nextAt = 0): Job {
  return { nextAt, fails: 0, failSince: 0, error: "" };
}

function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export class Collector {
  private db: Db;
  private call: Call;
  private limiter: Limiter;
  private marks: Pick<Marks, "get">;
  private events: EventStore;
  private now: () => number;
  private random: () => number;
  private traders = new Map<string, TraderState>();
  private known = new Set<string>();
  private catalogJob = newJob();
  private catalogRunning = false;
  private timers: NodeJS.Timeout[] = [];
  private latency = { found: [] as number[], ctime: [] as number[], seen: [] as number[] };
  upstreamOkMs = 0;

  constructor(o: CollectorOpts) {
    this.db = o.db;
    this.call = o.call;
    this.limiter = o.limiter;
    this.marks = o.marks;
    this.events = o.events;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.refreshKnown();
    for (const { trader_id } of this.db.prepare("SELECT trader_id FROM subscriptions").all() as { trader_id: string }[]) {
      this.traders.set(trader_id, this.loadState(trader_id));
    }
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.timers.push(setInterval(() => this.tick(), TICK_MS));
    this.timers.push(setInterval(() => this.maintain(), 3600_000));
    this.timers.push(setInterval(() => this.logLatency(), LATENCY_LOG_MS));
    this.maintain();
    this.tick();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  tick(): void {
    void this.step();
  }

  /** Start whatever is due; resolves when those jobs finish (start() calls it every 250 ms, tests await it). */
  async step(): Promise<void> {
    const now = this.now();
    const jobs: Promise<void>[] = [];
    if (!this.catalogRunning && now >= this.catalogJob.nextAt) jobs.push(this.runCatalog());
    for (const t of this.traders.values()) {
      this.updateHealth(t);
      if (t.running || !this.known.has(t.id)) continue;
      const kind = this.dueJob(t, now);
      if (kind) jobs.push(this.runJob(t, kind));
    }
    await Promise.all(jobs);
  }

  // ---------------------------------------------------------------- subscriptions

  setSubscriptions(ids: string[]): string[] {
    const want = [...new Set(ids)];
    const keep = new Set(want);
    const now = this.now();
    this.db.transaction(() => {
      for (const id of this.traders.keys()) if (!keep.has(id)) this.db.prepare("DELETE FROM subscriptions WHERE trader_id = ?").run(id);
      for (const id of want) {
        if (this.traders.has(id)) continue;
        this.db.prepare("INSERT OR IGNORE INTO subscriptions (trader_id, since_ms) VALUES (?, ?)").run(id, now);
        // Fills were not followed while unsubscribed: re-derive open rounds from the next snapshot (a still-open
        // position gets the same opened_ms back from the fills).
        this.db.prepare("UPDATE tracker SET synced = 0 WHERE trader_id = ?").run(id);
        this.db.prepare("DELETE FROM ledger WHERE trader_id = ? AND open = 1").run(id);
      }
    })();
    for (const [id, t] of this.traders) {
      if (!keep.has(id)) {
        t.removed = true;
        this.traders.delete(id);
      }
    }
    for (const id of want) if (!this.traders.has(id)) this.traders.set(id, this.loadState(id));
    log("info", "订阅已更新", { tracking: want.length, ids: want.join(",") });
    return want;
  }

  tracking(): string[] {
    return [...this.traders.keys()];
  }

  // ---------------------------------------------------------------- state

  private loadState(id: string): TraderState {
    const r = this.db.prepare("SELECT * FROM tracker WHERE trader_id = ?").get(id) as
      | { synced: number; history_done: number; last_new_fill_ms: number; last_fill_ts: number; has_positions: number }
      | undefined;
    if (!r) this.db.prepare("INSERT OR IGNORE INTO tracker (trader_id) VALUES (?)").run(id);
    const h = this.db.prepare("SELECT state FROM health WHERE trader_id = ?").get(id) as { state: HealthState } | undefined;
    return {
      id,
      booted: false,
      running: false,
      removed: false,
      synced: !!r?.synced,
      historyDone: !!r?.history_done,
      histPage: 1,
      lastNewFillMs: r?.last_new_fill_ms ?? 0,
      lastFillTs: r?.last_fill_ts ?? 0,
      hasPositions: !!r?.has_positions,
      lastCtime: 0,
      chase: null,
      histChase: null,
      pendingLatency: [],
      jobs: { boot: newJob(), fills: newJob(), detail: newJob(), history: newJob() },
      health: h?.state ?? "ok",
    };
  }

  private saveState(t: TraderState): void {
    this.db
      .prepare(
        `INSERT INTO tracker (trader_id, synced, history_done, last_new_fill_ms, last_fill_ts, has_positions) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(trader_id) DO UPDATE SET synced = excluded.synced, history_done = excluded.history_done,
           last_new_fill_ms = excluded.last_new_fill_ms, last_fill_ts = excluded.last_fill_ts, has_positions = excluded.has_positions`,
      )
      .run(t.id, +t.synced, +t.historyDone, t.lastNewFillMs, t.lastFillTs, +t.hasPositions);
  }

  tierOf(t: TraderState, now = this.now()): Tier {
    if (t.lastNewFillMs && now - t.lastNewFillMs < HOT_MS) return "hot";
    if (t.hasPositions) return "normal";
    if (now - t.lastFillTs > COLD_IDLE_MS) return "cold";
    return "normal";
  }

  private jitter(ms: number): number {
    return Math.round(ms * (0.8 + 0.4 * this.random()));
  }

  private interval(t: TraderState, kind: "fills" | "detail" | "history", now: number): number {
    if (kind === "fills") return TIERS[this.tierOf(t, now)].fills;
    if (kind === "detail") return t.chase && now < t.chase.until ? CHASE_EVERY_MS : TIERS[this.tierOf(t, now)].detail;
    if (!t.historyDone) return 0;
    return t.histChase ? HIST_EVERY_MS : HISTORY_MS;
  }

  private dueJob(t: TraderState, now: number): JobKind | null {
    if (!t.booted) return now >= t.jobs.boot.nextAt ? "boot" : null;
    const order: JobKind[] = t.chase ? ["detail", "fills", "history"] : ["fills", "detail", "history"];
    return order.find((k) => now >= t.jobs[k].nextAt) ?? null;
  }

  private async runJob(t: TraderState, kind: JobKind): Promise<void> {
    t.running = true;
    const job = t.jobs[kind];
    const started = this.now();
    try {
      if (kind === "boot") await this.boot(t);
      else if (kind === "fills") await this.pollFills(t);
      else if (kind === "detail") await this.detail(t);
      else await this.history(t);
      job.fails = 0;
      job.failSince = 0;
      job.error = "";
      if (kind !== "boot") {
        const now = this.now();
        // a new fill during this job may already have pulled the detail forward
        if (job.nextAt <= started) job.nextAt = now + this.jitter(this.interval(t, kind, now));
      }
    } catch (e) {
      const now = this.now();
      job.fails++;
      if (!job.failSince) job.failSince = now;
      job.error = errText(e);
      job.nextAt = now + this.jitter(BACKOFF_MS[Math.min(job.fails, BACKOFF_MS.length) - 1]);
      log(job.fails === 1 ? "warn" : "debug", "采集失败", {
        trader_id: t.id,
        job: kind,
        err: job.error,
        kind: e instanceof UpstreamError ? e.kind : "internal",
        fails: job.fails,
        ms: now - started,
      });
    } finally {
      t.running = false;
      this.updateHealth(t);
    }
  }

  private async get(path: string, body: Record<string, unknown>, pri: number): Promise<unknown> {
    await this.limiter.acquire(pri);
    const data = await this.call(path, body);
    this.upstreamOkMs = this.now();
    return data;
  }

  // ---------------------------------------------------------------- health (§4.1)

  private updateHealth(t: TraderState): void {
    if (t.removed) return;
    const now = this.now();
    let since = 0;
    let error = "";
    for (const j of Object.values(t.jobs)) {
      if (j.failSince && (!since || j.failSince < since)) {
        since = j.failSince;
        error = j.error;
      }
    }
    const age = since ? now - since : 0;
    const state: HealthState = age >= HEALTH_DOWN_MS ? "down" : age >= HEALTH_BACKOFF_MS ? "backoff" : "ok";
    if (state === t.health) return;
    t.health = state;
    const body = { trader_id: t.id, state, error: state === "ok" ? "" : error };
    this.db.transaction(() => {
      this.events.append("health", t.id, body, now);
      this.db
        .prepare("INSERT INTO health (trader_id, state, error, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(trader_id) DO UPDATE SET state = excluded.state, error = excluded.error, at_ms = excluded.at_ms")
        .run(t.id, state, body.error, now);
    })();
    this.events.notify();
    log(state === "ok" ? "info" : "warn", "交易员采集状态变化", { trader_id: t.id, state, err: body.error });
  }

  // ---------------------------------------------------------------- catalog (§2.1)

  private refreshKnown(): void {
    this.known = new Set((this.db.prepare("SELECT trader_id FROM traders").all() as { trader_id: string }[]).map((r) => r.trader_id));
  }

  async runCatalog(): Promise<void> {
    this.catalogRunning = true;
    const job = this.catalogJob;
    try {
      const rows: TraderRow[] = [];
      for (let page = 1; page <= 50; page++) {
        const p = parseTraderPage(await this.get(PATHS.traders, traderListBody(page), PRI.catalog));
        rows.push(...p.items);
        if (!p.hasNext || !p.items.length) break;
      }
      const now = this.now();
      this.db.transaction(() => {
        const up = this.db.prepare(
          `INSERT INTO traders (trader_id, name, avatar_url, intro, portfolio_key, status, rank, stats_json, seen_ms, updated_ms)
           VALUES (@trader_id, @name, @avatar_url, @intro, @portfolio_key, @status, @rank, @stats_json, @now, @now)
           ON CONFLICT(trader_id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url, intro = excluded.intro,
             portfolio_key = excluded.portfolio_key, status = excluded.status, rank = excluded.rank,
             stats_json = excluded.stats_json, seen_ms = excluded.seen_ms, updated_ms = excluded.updated_ms`,
        );
        rows.forEach((r, i) => up.run({ ...r, rank: i + 1, stats_json: r.stats ? JSON.stringify(r.stats) : null, now }));
      })();
      this.refreshKnown();
      job.fails = 0;
      job.failSince = 0;
      job.nextAt = now + this.jitter(CATALOG_MS);
      log("info", "交易员目录已刷新", { traders: rows.length });
    } catch (e) {
      const now = this.now();
      job.fails++;
      job.nextAt = now + this.jitter(BACKOFF_MS[Math.min(job.fails, BACKOFF_MS.length) - 1]);
      log("warn", "交易员目录刷新失败", { err: errText(e), fails: job.fails });
    } finally {
      this.catalogRunning = false;
    }
  }

  // ---------------------------------------------------------------- boot

  private async boot(t: TraderState): Promise<void> {
    // after downtime, closes that happened meanwhile end their rounds before the snapshot is matched
    if (t.historyDone) await this.historyIncremental(t);
    await this.pollFills(t);
    await this.detail(t);
    const now = this.now();
    t.booted = true;
    t.jobs.fills.nextAt = now + this.jitter(this.interval(t, "fills", now));
    if (t.jobs.detail.nextAt <= now) t.jobs.detail.nextAt = now + this.jitter(this.interval(t, "detail", now));
    t.jobs.history.nextAt = t.historyDone ? now + this.jitter(HISTORY_MS) : now;
    if (t.histChase) t.jobs.history.nextAt = Math.min(t.jobs.history.nextAt, now + HIST_FIRST_MS);
    log("info", "开始采集", { trader_id: t.id, tier: this.tierOf(t, now), synced: t.synced, history_done: t.historyDone });
  }

  // ---------------------------------------------------------------- ledger storage

  private loadRounds(id: string): L.Round[] {
    const rows = this.db
      .prepare("SELECT * FROM ledger WHERE trader_id = ? AND (open = 1 OR closed_ms > ?) ORDER BY opened_ms")
      .all(id, this.now() - RECENT_ROUNDS_MS) as RoundRow[];
    return rows.map((r) => ({ ...r, open: !!r.open }));
  }

  private saveRounds(rounds: L.Round[]): void {
    const up = this.db.prepare(
      `INSERT INTO ledger (trader_id, symbol, side, opened_ms, position_id, open, closed_ms, closed_by, size, peak, size_ms, last_open_ms, last_close_ms, src)
       VALUES (@trader_id, @symbol, @side, @opened_ms, @position_id, @open, @closed_ms, @closed_by, @size, @peak, @size_ms, @last_open_ms, @last_close_ms, @src)
       ON CONFLICT(trader_id, position_id) DO UPDATE SET open = excluded.open, closed_ms = excluded.closed_ms, closed_by = excluded.closed_by,
         size = excluded.size, peak = excluded.peak, size_ms = excluded.size_ms, last_open_ms = excluded.last_open_ms,
         last_close_ms = excluded.last_close_ms`,
    );
    this.db.transaction(() => {
      for (const r of rounds) up.run({ ...r, open: +r.open });
    })();
  }

  /** Store fills; returns the ones not seen before. */
  private insertFills(id: string, fills: Fill[]): Fill[] {
    const now = this.now();
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO fills (trader_id, symbol, side, action, ts_ms, size, price, seen_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const fresh: Fill[] = [];
    this.db.transaction(() => {
      for (const f of fills) if (ins.run(id, f.symbol, f.side, f.action, f.ts, f.size, f.price, now).changes) fresh.push(f);
    })();
    return fresh;
  }

  // ---------------------------------------------------------------- fills (§2.3)

  /**
   * Page 1 of the fills (more pages while every fill on a page is new). Before the trader is synced this only
   * records a baseline; afterwards new fills update the ledger, make the trader hot, pull the detail forward,
   * and closing fills start the history chase.
   */
  private async pollFills(t: TraderState): Promise<{ items: Fill[]; pages: number; hasNext: boolean }> {
    const pri = TIERS[this.tierOf(t)].pri;
    const items: Fill[] = [];
    const fresh: Fill[] = [];
    let page = 1;
    let hasNext = false;
    let gap = false;
    for (;;) {
      const p = parseFillPage(await this.get(PATHS.fills, pagedBody(t.id, page), pri));
      items.push(...p.items);
      const f = this.insertFills(t.id, p.items);
      fresh.push(...f);
      hasNext = p.hasNext;
      if (!t.synced || f.length < p.items.length || !p.hasNext) break;
      if (page >= CATCHUP_PAGES) {
        gap = true;
        break;
      }
      page++;
    }
    for (const f of items) t.lastFillTs = Math.max(t.lastFillTs, f.ts);
    if (t.synced && fresh.length) {
      const now = this.now();
      if (gap) {
        // too many fills missed (long downtime): rebuild open rounds from the next snapshot
        log("warn", "成交缺口过大，重新对齐仓位", { trader_id: t.id, pages: page });
        t.synced = false;
        this.db.prepare("DELETE FROM ledger WHERE trader_id = ? AND open = 1").run(t.id);
      } else {
        const rounds = this.loadRounds(t.id);
        const touched = L.applyFills(rounds, t.id, fresh);
        this.saveRounds([...touched]);
        t.lastNewFillMs = now;
        const newest = Math.max(...fresh.map((f) => f.ts));
        t.chase = { fillTs: Math.max(newest, t.chase?.fillTs ?? 0), until: now + CHASE_MAX_MS };
        t.jobs.detail.nextAt = Math.min(t.jobs.detail.nextAt, now);
        for (const f of fresh) t.pendingLatency.push({ fillTs: f.ts, foundAt: now });
        if (t.pendingLatency.length > 200) t.pendingLatency.splice(0, t.pendingLatency.length - 200);
        const closes = fresh.filter((f) => f.action === "close");
        if (closes.length) {
          const keys = t.histChase?.keys ?? new Map<string, number>();
          for (const f of closes) keys.set(L.posKey(f.symbol, f.side), Math.max(keys.get(L.posKey(f.symbol, f.side)) ?? 0, f.ts));
          t.histChase = { keys, until: now + HIST_FIRST_MS + HIST_CHASE_MS };
          t.jobs.history.nextAt = Math.min(t.jobs.history.nextAt, now + HIST_FIRST_MS);
        }
        log("info", "发现新成交", {
          trader_id: t.id,
          fills: fresh.length,
          lag_ms: now - newest,
          detail: fresh.map((f) => `${f.action}:${f.symbol}:${f.side}:${f.size}@${f.price}`).join(" "),
        });
      }
    }
    this.saveState(t);
    return { items, pages: page, hasNext };
  }

  // ---------------------------------------------------------------- detail (§2.2) → snapshot

  /** All pages of the positions, consistent with one another (same total, one ctime), or it throws. */
  async fetchDetail(id: string, pri: number): Promise<DetailResult> {
    let lastErr = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const positions: UpPosition[] = [];
      let total = -1;
      let equity = 0;
      let consistent = true;
      for (let page = 1; ; page++) {
        const p = parseDetailPage(await this.get(PATHS.detail, detailBody(id, page), pri));
        if (page === 1) {
          total = p.total;
          equity = p.equity;
        } else if (p.total !== total) {
          consistent = false;
          lastErr = `翻页时持仓总数变了（${total} → ${p.total}）`;
          break;
        }
        positions.push(...p.positions);
        if (!p.hasNext) break;
        if (page >= MAX_DETAIL_PAGES) throw new UpstreamError("parse", `持仓超过 ${MAX_DETAIL_PAGES} 页`);
      }
      if (consistent && positions.length !== total) {
        consistent = false;
        lastErr = `持仓条数不符：拉到 ${positions.length}，total ${total}`;
      }
      const ctimes = new Set(positions.map((p) => p.ctime));
      if (consistent && ctimes.size > 1) {
        consistent = false;
        lastErr = "翻页期间上游快照更新了（ctime 不一致）";
      }
      if (consistent) return { equity, positions, ctime: positions.length ? positions[0].ctime : null };
    }
    throw new UpstreamError("parse", `快照不完整，已丢弃：${lastErr}`);
  }

  private async detail(t: TraderState): Promise<void> {
    const pri = TIERS[this.tierOf(t)].pri;
    const fetchedAt = this.now();
    const d = await this.fetchDetail(t.id, pri);
    if (d.ctime !== null && d.ctime < t.lastCtime) {
      log("debug", "上游快照比已处理的旧，跳过", { trader_id: t.id, ctime: d.ctime, last: t.lastCtime });
      return;
    }
    const prev = this.sentOf(t.id);
    const estimated = d.ctime === null;
    const takenAt = estimated ? S.emptyTakenAt(prev, fetchedAt) : d.ctime!;

    let rounds = this.loadRounds(t.id);
    let rec = L.reconcile(rounds, d.positions, takenAt);
    if (rec.unknown.length) {
      // an opening fill not polled yet may own it; otherwise walk the fills back to where the round began
      const pf = await this.pollFills(t);
      rounds = this.loadRounds(t.id);
      rec = L.reconcile(rounds, d.positions, takenAt);
      if (rec.unknown.length) {
        await this.search(t, rounds, rec.unknown, takenAt, pf, pri);
        rec = L.reconcile(rounds, d.positions, takenAt);
        if (rec.unknown.length) throw new Error(`仍有 ${rec.unknown.length} 个持仓没有仓位轮次`);
      }
    }
    L.closeMissing(rounds, d.positions, takenAt);
    this.saveRounds(rounds);

    const now = this.now();
    t.synced = true;
    t.hasPositions = d.positions.length > 0;
    if (d.ctime !== null) t.lastCtime = Math.max(t.lastCtime, d.ctime);
    this.recordLatency(t, d.ctime, now);
    // an empty account's time is only a lower bound; if the ledger is flat too, the close has shown up
    const caughtUp = takenAt > (t.chase?.fillTs ?? 0) || (estimated && !rounds.some((r) => r.open));
    if (t.chase && (caughtUp || now >= t.chase.until)) t.chase = null;
    this.saveState(t);

    const snap = S.buildSnapshot(t.id, takenAt, this.interval(t, "detail", now), d.equity, d.positions, rec.assigned, (s) => this.marks.get(s));
    if (typeof snap === "string") {
      log("error", "快照未发送", { trader_id: t.id, err: snap });
      throw new Error(snap);
    }
    if (!S.shouldEmit(prev, takenAt, estimated, now)) return;
    this.db.transaction(() => {
      this.events.append("snapshot", t.id, snap, now);
      this.db
        .prepare(
          `INSERT INTO snapshots (trader_id, taken_ms, sent_ms, estimated, body) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(trader_id) DO UPDATE SET taken_ms = excluded.taken_ms, sent_ms = excluded.sent_ms, estimated = excluded.estimated, body = excluded.body`,
        )
        .run(t.id, takenAt, now, +estimated, JSON.stringify(snap));
    })();
    this.events.notify();
    log("debug", "快照已发送", { trader_id: t.id, taken_at_ms: takenAt, positions: snap.positions.length, estimated });
  }

  private sentOf(id: string): S.Sent | null {
    const r = this.db.prepare("SELECT taken_ms, sent_ms, estimated FROM snapshots WHERE trader_id = ?").get(id) as
      | { taken_ms: number; sent_ms: number; estimated: number }
      | undefined;
    return r ? { taken_ms: r.taken_ms, sent_ms: r.sent_ms, estimated: !!r.estimated } : null;
  }

  latestSnapshots(ids: string[]): S.Snapshot[] {
    const rows = (
      ids.length
        ? this.db.prepare(`SELECT body FROM snapshots WHERE trader_id IN (${ids.map(() => "?").join(",")})`).all(...ids)
        : this.db.prepare("SELECT s.body FROM snapshots s JOIN subscriptions u ON u.trader_id = s.trader_id").all()
    ) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as S.Snapshot);
  }

  /** The previous round of this key ended at the boundary; the current one started after it. */
  private boundary(rounds: L.Round[], id: string, p: UpPosition): number {
    let b = 0;
    for (const r of rounds) if (!r.open && r.symbol === p.symbol && r.side === p.side) b = Math.max(b, r.closed_ms);
    const c = this.db
      .prepare("SELECT MAX(closed_ms) AS m FROM closed WHERE trader_id = ? AND symbol = ? AND side = ? AND full = 1")
      .get(id, p.symbol, p.side) as { m: number | null };
    return Math.max(b, c.m ?? 0);
  }

  /** §5.1 rule 4: walk the fills back (≤ 20 pages) to each unknown position's first opening fill. */
  private async search(
    t: TraderState,
    rounds: L.Round[],
    unknown: UpPosition[],
    atMs: number,
    first: { items: Fill[]; pages: number; hasNext: boolean },
    pri: number,
  ): Promise<void> {
    const fetched = [...first.items];
    let page = first.pages;
    let exhausted = !first.hasNext;
    const pending = new Map(unknown.map((p) => [L.posKey(p.symbol, p.side), p]));
    const settle = (p: UpPosition, opened: number, src: L.RoundSrc) => {
      const id = L.positionId(t.id, p.symbol, p.side, opened);
      const same = rounds.find((r) => r.position_id === id);
      if (same) Object.assign(same, { open: true, closed_ms: 0, closed_by: "", size: p.size, size_ms: atMs });
      else {
        const r = L.newRound(t.id, p.symbol, p.side, opened, p.size, atMs, src);
        rounds.push(r);
      }
      log(src === "seen" ? "warn" : "info", src === "seen" ? "找不到开仓成交，用首次看到的快照时间作开仓时间" : "已找到持仓的开仓时间", {
        trader_id: t.id,
        symbol: p.symbol,
        side: p.side,
        opened_ms: opened,
        src,
        pages: page,
      });
    };
    for (;;) {
      const desc = [...fetched].sort((a, b) => b.ts - a.ts);
      for (const [k, p] of pending) {
        const own = desc.filter((f) => f.symbol === p.symbol && f.side === p.side);
        const r = L.findRoundStart(own, p.size, atMs, this.boundary(rounds, t.id, p), exhausted);
        if (r === "more") continue;
        if (r === "none") settle(p, atMs, "seen");
        else settle(p, r.opened_ms, r.src);
        pending.delete(k);
      }
      if (!pending.size) return;
      if (exhausted || page >= SEARCH_PAGES) {
        for (const p of pending.values()) settle(p, atMs, "seen");
        return;
      }
      page++;
      const p = parseFillPage(await this.get(PATHS.fills, pagedBody(t.id, page), pri));
      this.insertFills(t.id, p.items);
      fetched.push(...p.items);
      exhausted = !p.hasNext || !p.items.length;
    }
  }

  /** Preview for /v1/traders/get when there is no local snapshot: one live fetch, nothing stored. Positions
   * without a known round get a provisional opened_ms (the upstream ctime). */
  async preview(id: string): Promise<S.Snapshot | null> {
    const d = await this.fetchDetail(id, PRI.preview);
    const takenAt = d.ctime ?? S.emptyTakenAt(null, this.now());
    const rounds = this.loadRounds(id);
    const owners = new Map<string, L.Round>();
    for (const p of d.positions) {
      owners.set(L.posKey(p.symbol, p.side), L.openRound(rounds, p.symbol, p.side) ?? L.newRound(id, p.symbol, p.side, takenAt, p.size, takenAt, "seen"));
    }
    const snap = S.buildSnapshot(id, takenAt, TIERS.normal.detail, d.equity, d.positions, owners, (s) => this.marks.get(s));
    return typeof snap === "string" ? null : snap;
  }

  // ---------------------------------------------------------------- history (§2.4)

  private async history(t: TraderState): Promise<void> {
    const now = this.now();
    if (t.histChase && now >= t.histChase.until) t.histChase = null;
    if (t.historyDone || t.histChase) await this.historyIncremental(t);
    if (!t.historyDone) await this.historyBackfill(t);
  }

  private async historyIncremental(t: TraderState): Promise<void> {
    for (let page = 1; page <= HISTORY_CATCHUP_PAGES; page++) {
      const p = parseHistoryPage(await this.get(PATHS.history, pagedBody(t.id, page), PRI.history));
      const fresh = this.ingestClosed(t, p.items);
      if (!t.historyDone || fresh < p.items.length || !p.hasNext) break;
    }
  }

  private async historyBackfill(t: TraderState): Promise<void> {
    for (let i = 0; i < BACKFILL_PAGES_PER_RUN; i++) {
      const p = parseHistoryPage(await this.get(PATHS.history, pagedBody(t.id, t.histPage), PRI.history));
      this.ingestClosed(t, p.items);
      if (!p.hasNext || !p.items.length) {
        t.historyDone = true;
        t.histPage = 1;
        this.saveState(t);
        const n = (this.db.prepare("SELECT COUNT(*) AS n FROM closed WHERE trader_id = ?").get(t.id) as { n: number }).n;
        log("info", "历史仓位已补全", { trader_id: t.id, closed: n });
        return;
      }
      t.histPage++;
    }
  }

  /** Store history records as Closed rows (reusing the ledger's ids, §5.1 rule 5). Returns how many were new. */
  private ingestClosed(t: TraderState, recs: UpClosed[]): number {
    const rounds = this.loadRounds(t.id);
    const exists = this.db.prepare("SELECT 1 FROM closed WHERE trader_id = ? AND symbol = ? AND side = ? AND create_ms = ? AND closed_ms = ?");
    const ins = this.db.prepare(
      `INSERT INTO closed (trader_id, position_id, symbol, side, opened_ms, closed_ms, create_ms, open_px, close_px, size, lever, margin, pnl, full)
       VALUES (@trader_id, @position_id, @symbol, @side, @opened_ms, @closed_ms, @create_ms, @open_px, @close_px, @size, @lever, @margin, @pnl, @full)
       ON CONFLICT(trader_id, position_id) DO UPDATE SET closed_ms = excluded.closed_ms, create_ms = excluded.create_ms,
         open_px = excluded.open_px, close_px = excluded.close_px, size = excluded.size, lever = excluded.lever,
         margin = excluded.margin, pnl = excluded.pnl, full = excluded.full
       WHERE excluded.closed_ms > closed.closed_ms`,
    );
    let fresh = 0;
    const touched = new Set<L.Round>();
    this.db.transaction(() => {
      for (const rec of recs) {
        if (exists.get(t.id, rec.symbol, rec.side, rec.create_ms, rec.utime_ms)) continue;
        fresh++;
        const r = L.matchClosed(rounds, rec);
        const row = L.toClosed(t.id, rec, r);
        ins.run({ ...row, trader_id: t.id, create_ms: rec.create_ms, full: +row.full });
        if (r && L.closesRound(r, rec)) {
          Object.assign(r, { open: false, size: 0, closed_ms: rec.utime_ms, closed_by: "history" });
          touched.add(r);
        }
        if (t.histChase) {
          const k = L.posKey(rec.symbol, rec.side);
          const want = t.histChase.keys.get(k);
          if (want !== undefined && rec.utime_ms + 2000 >= want) t.histChase.keys.delete(k);
        }
      }
    })();
    if (touched.size) this.saveRounds([...touched]);
    if (t.histChase && !t.histChase.keys.size) t.histChase = null;
    return fresh;
  }

  closedPositions(id: string, limit: number, beforeMs: number): L.ClosedRow[] {
    const rows = this.db
      .prepare(
        `SELECT position_id, symbol, side, opened_ms, closed_ms, open_px, close_px, size, lever, margin, pnl, full FROM closed
         WHERE trader_id = ? AND (? = 0 OR closed_ms < ?) ORDER BY closed_ms DESC LIMIT ?`,
      )
      .all(id, beforeMs, beforeMs, limit) as (Omit<L.ClosedRow, "full"> & { full: number })[];
    return rows.map((r) => ({ ...r, full: !!r.full }));
  }

  // ---------------------------------------------------------------- latency (§4.3) and maintenance

  private recordLatency(t: TraderState, ctime: number | null, now: number): void {
    if (ctime === null || !t.pendingLatency.length) return;
    const keep: typeof t.pendingLatency = [];
    for (const x of t.pendingLatency) {
      if (ctime > x.fillTs) {
        this.latency.found.push(x.foundAt - x.fillTs);
        this.latency.ctime.push(ctime - x.fillTs);
        this.latency.seen.push(now - x.fillTs);
      } else if (now - x.foundAt < 10 * 60_000) keep.push(x);
    }
    t.pendingLatency = keep;
    for (const k of ["found", "ctime", "seen"] as const) if (this.latency[k].length > 2000) this.latency[k].splice(0, this.latency[k].length - 2000);
  }

  private logLatency(): void {
    const l = this.latency;
    if (!l.found.length) return;
    log("info", "成交延迟", {
      n: l.found.length,
      found_p50_ms: pct(l.found, 50),
      found_p90_ms: pct(l.found, 90),
      ctime_p50_ms: pct(l.ctime, 50),
      ctime_p90_ms: pct(l.ctime, 90),
      snapshot_p50_ms: pct(l.seen, 50),
      snapshot_p90_ms: pct(l.seen, 90),
      queue: this.limiter.waiting,
    });
  }

  maintain(): void {
    const now = this.now();
    try {
      const ev = this.events.prune(now);
      const fills = this.db.prepare("DELETE FROM fills WHERE ts_ms < ?").run(now - KEEP_FILLS_MS).changes;
      const rounds = this.db.prepare("DELETE FROM ledger WHERE open = 0 AND closed_ms < ?").run(now - KEEP_ROUNDS_MS).changes;
      this.db.pragma("wal_checkpoint(TRUNCATE)");
      if (ev || fills || rounds) log("info", "清理旧数据", { events: ev, fills, rounds });
    } catch (e) {
      log("error", "清理失败", { err: errText(e) });
    }
  }

  // ---------------------------------------------------------------- catalog reads for the API

  isKnown(id: string): boolean {
    return this.known.has(id);
  }

  isActive(row: { status: number; seen_ms: number }, now = this.now()): boolean {
    return row.status === 1 && now - row.seen_ms <= INACTIVE_MS;
  }
}
