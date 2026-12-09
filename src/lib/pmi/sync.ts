import { randomUUID } from "node:crypto";
import { getDb } from "../server/db.ts";
import { logger } from "../server/log.ts";
import { raiseAlert } from "../server/alert.ts";
import { storeMetrics, storeBars, storeFunding, syncState } from "./store.ts";
import { finite, seconds } from "../data/pmi-metrics.ts";
import { shares } from "./math.ts";
import type { Observation, Metric, Bar, Funding } from "./types.ts";
const host = "https://fapi.binance.com";
/** Gap look-back for the REST endpoints. They only keep about 30 days; this stays far inside that. */
const GAP_HOURS = 48;
const GAP_LIMIT = 500;

export function acquireLease(owner: string, now: number) {
  return (
    getDb()
      .prepare(
        "INSERT INTO pmi_locks VALUES ('sync',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE pmi_locks.expires_at<?",
      )
      .run(owner, now + 180, now).changes === 1
  );
}

/** 15-minute slots in [from,to] that no row of this metric covers, whatever its origin. */
export function missingSlots(metric: Metric, from: number, to: number) {
  const have = new Set(
    (
      getDb()
        .prepare(
          "SELECT observed_at t FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND metric=? AND observed_at>=? AND observed_at<=?",
        )
        .all(metric, from, to) as { t: number }[]
    ).map((r) => r.t),
  );
  const out: number[] = [];
  for (let t = Math.ceil(from / 900) * 900; t <= to; t += 900)
    if (!have.has(t)) out.push(t);
  return out;
}

type Fetched = { rows: Observation[]; rejected: number };

/**
 * A REST row is known from the moment its response has been received and parsed, never earlier: the receipt
 * time is taken after `get` resolves (which includes the JSON parse), so a slow response cannot make a row
 * look available at a decision time it missed.
 */
export async function fetchMetric(
  get: (path: string) => Promise<unknown>,
  endpoint: string,
  metric: Metric,
  query: string,
  clock: () => number = () => Math.floor(Date.now() / 1000),
): Promise<Fetched> {
  const rows = (await get(
    `${host}/futures/data/${endpoint}?symbol=BTCUSDT&period=15m&${query}`,
  )) as Record<string, unknown>[];
  const received = clock();
  if (!Array.isArray(rows)) throw new Error("not array");
  const out: Observation[] = [];
  let rejected = 0;
  for (const r of rows) {
    if (r.symbol !== "BTCUSDT") throw new Error("symbol mismatch");
    const t = seconds(Number(r.timestamp)),
      value = finite(metric === "oi" ? r.sumOpenInterest : r.longShortRatio);
    const long = finite(r.longAccount),
      short = finite(r.shortAccount);
    if (
      !Number.isFinite(t) ||
      t > received ||
      value == null ||
      value <= 0 ||
      (metric !== "oi" && !shares(value, long, short))
    ) {
      // Exchange precision changes must be visible, never a silent hole
      rejected++;
      continue;
    }
    out.push({
      source: "binance-futures",
      symbol: "BTCUSDT",
      metric,
      period: 900,
      t,
      availableAt: received,
      value,
      long,
      short,
      origin: "rest",
      availability: "received",
      quality: "valid",
      rawRef: endpoint,
    });
  }
  return { rows: out, rejected };
}

type RestFunding = { symbol: string; fundingTime: number; fundingRate: string };
/**
 * REST settlements as rows: known from their receipt time, never earlier. A settlement covers the period since
 * the previous one; without a neighbour there is no evidence, so the interval stays null instead of guessed.
 */
export function fundingFromRest(rows: RestFunding[], received: number, source = "rest:fundingRate") {
  const settlements = rows
    .filter(
      (r) =>
        r.symbol === "BTCUSDT" &&
        seconds(r.fundingTime) <= received &&
        finite(r.fundingRate) != null,
    )
    .map((r) => ({ t: seconds(r.fundingTime), rate: Number(r.fundingRate) }))
    .sort((a, b) => a.t - b.t);
  const out: Funding[] = settlements.map((s, i) => {
    const gap = i > 0 ? (s.t - settlements[i - 1].t) / 3600 : null;
    const intervalHours =
      gap != null && Number.isInteger(gap) && gap >= 1 && gap <= 24 ? gap : null;
    return {
      t: s.t,
      rate: s.rate,
      intervalHours,
      availableAt: received,
      availability: "received" as const,
      rawRef:
        intervalHours == null
          ? `${source}; interval unknown`
          : `${source}; interval derived from previous settlement (${intervalHours}h)`,
    };
  });
  return { out, rejected: rows.length - settlements.length };
}

/**
 * Fill settled rates the 12-row live pull missed (a stop, or the days before PMI was switched on), from the
 * REST history with a time range. The rows are labelled as received now: they say what the rate was, not
 * that anyone knew it at the time, so they serve research costs and never a past decision.
 */
export async function backfillFunding(from: number, to: number) {
  const r = await fetch(
    `${host}/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=${from * 1000}&endTime=${to * 1000}&limit=1000`,
    { signal: AbortSignal.timeout(12000), cache: "no-store" },
  );
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const rows = (await r.json()) as RestFunding[];
  if (!Array.isArray(rows)) throw new Error("not array");
  const { out, rejected } = fundingFromRest(rows, Math.floor(Date.now() / 1000), "rest:fundingRate backfill");
  return { fetched: rows.length, stored: storeFunding(out), rejected };
}

export async function syncLive() {
  const owner = randomUUID(),
    now = Math.floor(Date.now() / 1000);
  if (!acquireLease(owner, now)) return { busy: true };
  const results: {
    endpoint: string;
    status: string;
    rows?: number;
    rejected?: number;
    error?: string;
  }[] = [];
  const get = async (path: string) => {
    const r = await fetch(path, {
      signal: AbortSignal.timeout(12000),
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const task = async (
    endpoint: string,
    fn: () => Promise<{ rows: number; rejected?: number }>,
  ) => {
    try {
      const r = await fn();
      results.push({ endpoint, status: "ok", ...r });
      syncState(`live:${endpoint}`, "ok", r);
    } catch (e) {
      const error = (e as Error).message;
      results.push({ endpoint, status: "error", error });
      syncState(`live:${endpoint}`, "error", { error });
    }
    await new Promise((r) => setTimeout(r, 250));
  };
  try {
    for (const [endpoint, metric] of [
      ["globalLongShortAccountRatio", "allRatio"],
      ["topLongShortAccountRatio", "topAccountRatio"],
      ["topLongShortPositionRatio", "topPositionRatio"],
      ["openInterestHist", "oi"],
    ] as const) {
      await task(endpoint, async () => {
        const started = Math.floor(Date.now() / 1000);
        const gaps = missingSlots(metric, started - GAP_HOURS * 3600, started);
        // The regular pull covers the newest 8 samples (2 hours). Anything wider is a hole left by a stop,
        // and is asked for in one bounded request that fills the most recent part first.
        const query =
          gaps.length > 8
            ? `limit=${GAP_LIMIT}&startTime=${Math.max(gaps[0], gaps.at(-1)! - (GAP_LIMIT - 1) * 900) * 1000}&endTime=${gaps.at(-1)! * 1000}`
            : "limit=8";
        const got = await fetchMetric(get, endpoint, metric, query);
        const rows = storeMetrics(got.rows);
        syncState(`live:gap:${endpoint}`, gaps.length > 8 ? "partial" : "ok", {
          missing: gaps.length,
          windowHours: GAP_HOURS,
          backfilled: gaps.length > 8,
        });
        return { rows, rejected: got.rejected, gaps: gaps.length };
      });
    }
    for (const source of ["binance-futures", "binance-spot"] as const)
      await task(source + "-bars", async () => {
        const url =
          source === "binance-futures"
            ? host + "/fapi/v1/klines"
            : "https://data-api.binance.vision/api/v3/klines";
        const rows = (await get(
          url + "?symbol=BTCUSDT&interval=1h&limit=48",
        )) as unknown[][];
        if (!Array.isArray(rows)) throw new Error("not array");
        const received = Math.floor(Date.now() / 1000);
        let rejected = 0;
        const out: Bar[] = rows.flatMap((r) => {
          const t = seconds(Number(r[0])),
            [o, h, l, c, v] = r.slice(1, 6).map(Number),
            tbv = finite(r[9]);
          if (
            t + 3600 > received ||
            ![t, o, h, l, c, v].every(Number.isFinite) ||
            l <= 0 ||
            h < Math.max(o, c) ||
            l > Math.min(o, c) ||
            v < 0 ||
            tbv == null ||
            tbv < 0 ||
            tbv > v
          ) {
            rejected++;
            return [];
          }
          return [
            {
              source,
              t,
              o,
              h,
              l,
              c,
              v,
              tbv,
              availableAt: received,
              availability: "received" as const,
              rawRef: "rest:klines",
            },
          ];
        });
        return { rows: storeBars(out), rejected };
      });
    await task("fundingRate", async () => {
      const rows = (await get(
        `${host}/fapi/v1/fundingRate?symbol=BTCUSDT&limit=12`,
      )) as { symbol: string; fundingTime: number; fundingRate: string }[];
      if (!Array.isArray(rows)) throw new Error("not array");
      const { out, rejected } = fundingFromRest(rows, Math.floor(Date.now() / 1000));
      return { rows: storeFunding(out), rejected };
    });
    if (process.env.PMI_ARCHIVE_ENABLED === "1") {
      const { backfillBatch } = await import("./backfill.ts");
      await backfillBatch();
    }
    const failed = results.filter((r) => r.status === "error");
    if (failed.length)
      raiseAlert(
        "datasource",
        "PMI 公开数据同步失败",
        Object.fromEntries(failed.map((r) => [r.endpoint, r.error ?? "未知"])),
      );
    const cursor = getDb()
      .prepare("SELECT status,updated_at,detail FROM pmi_sync_state WHERE key='archive:cursor'")
      .get() as { status: string; updated_at: number; detail: string } | undefined;
    if (process.env.PMI_ARCHIVE_ENABLED === "1" && cursor?.status === "error")
      raiseAlert("gap", "PMI 归档回补停在某一天", {
        停在: cursor.detail,
        最后更新: new Date(cursor.updated_at * 1000).toISOString(),
      });
    return { results };
  } finally {
    getDb()
      .prepare("DELETE FROM pmi_locks WHERE name='sync' AND owner=?")
      .run(owner);
  }
}
const global = globalThis as typeof globalThis & {
  __pmiTimer?: NodeJS.Timeout;
  __pmiStateTimer?: NodeJS.Timeout;
  __pmiBusy?: boolean;
  __pmiStateBusy?: boolean;
};
export function startPmi() {
  if (process.env.PMI_ENABLED !== "1" || global.__pmiTimer) return;
  const run = async () => {
    if (global.__pmiBusy) return;
    global.__pmiBusy = true;
    try {
      const r = await syncLive();
      logger.info("datasource", "PMI BTC 公开原始数据采样", r);
    } catch (e) {
      logger.warn("datasource", "PMI 采样失败", {
        error: (e as Error).message,
      });
    } finally {
      global.__pmiBusy = false;
    }
  };
  // The state engine runs in a child process with its own heap: it reads 460 days of raw rows, which the
  // 1.6 GB production box cannot afford inside the web process.
  const runStates = async () => {
    if (global.__pmiStateBusy) return;
    global.__pmiStateBusy = true;
    try {
      const { stateJobDue, runStateJob } = await import("./states.ts");
      if (stateJobDue(Math.floor(Date.now() / 1000))) await runStateJob();
    } catch (e) {
      logger.warn("engine", "PMI 状态计算启动失败", {
        error: (e as Error).message,
      });
    } finally {
      global.__pmiStateBusy = false;
    }
  };
  void run();
  void runStates();
  global.__pmiTimer = setInterval(run, 15 * 60_000);
  global.__pmiTimer.unref();
  global.__pmiStateTimer = setInterval(runStates, 5 * 60_000);
  global.__pmiStateTimer.unref();
}
