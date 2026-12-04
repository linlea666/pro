import { randomUUID } from "node:crypto";
import { getDb } from "../server/db.ts";
import { logger } from "../server/log.ts";
import { storeMetrics, storeBars, storeFunding, syncState } from "./store.ts";
import { finite, seconds } from "../data/pmi-metrics.ts";
import { shares } from "./math.ts";
import type { Observation, Metric, Bar } from "./types.ts";
const host = "https://fapi.binance.com";
export function acquireLease(owner: string, now: number) {
  return (
    getDb()
      .prepare(
        "INSERT INTO pmi_locks VALUES ('sync',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE pmi_locks.expires_at<?",
      )
      .run(owner, now + 180, now).changes === 1
  );
}
export async function syncLive() {
  const owner = randomUUID(),
    now = Math.floor(Date.now() / 1000);
  if (!acquireLease(owner, now)) return { busy: true };
  const results: {
    endpoint: string;
    status: string;
    rows?: number;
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
  const task = async (endpoint: string, fn: () => Promise<number>) => {
    try {
      const rows = await fn();
      results.push({ endpoint, status: "ok", rows });
      syncState(`live:${endpoint}`, "ok", { rows });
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
        const rows = (await get(
          `${host}/futures/data/${endpoint}?symbol=BTCUSDT&period=15m&limit=8`,
        )) as Record<string, unknown>[];
        if (!Array.isArray(rows)) throw new Error("not array");
        const received = Math.floor(Date.now() / 1000);
        const out: Observation[] = [];
        for (const r of rows) {
          if (r.symbol !== "BTCUSDT") throw new Error("symbol mismatch");
          const t = seconds(Number(r.timestamp)),
            value = finite(
              metric === "oi" ? r.sumOpenInterest : r.longShortRatio,
            );
          const long = finite(r.longAccount),
            short = finite(r.shortAccount);
          if (
            !Number.isFinite(t) ||
            t > received ||
            value == null ||
            value <= 0 ||
            (metric !== "oi" && !shares(value, long, short))
          )
            continue;
          out.push({
            source: "binance-futures",
            symbol: "BTCUSDT",
            metric: metric as Metric,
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
        return storeMetrics(out);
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
        const out: Bar[] = rows.flatMap((r) => {
          const t = seconds(Number(r[0])),
            [o, h, l, c, v] = r.slice(1, 6).map(Number),
            tbv = finite(r[9]);
          return t + 3600 > received ||
            ![t, o, h, l, c, v].every(Number.isFinite) ||
            l <= 0 ||
            h < Math.max(o, c) ||
            l > Math.min(o, c) ||
            v < 0 ||
            tbv == null ||
            tbv < 0 ||
            tbv > v
            ? []
            : [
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
        return storeBars(out);
      });
    await task("fundingRate", async () => {
      const rows = (await get(
        `${host}/fapi/v1/fundingRate?symbol=BTCUSDT&limit=12`,
      )) as { symbol: string; fundingTime: number; fundingRate: string }[];
      const received = Math.floor(Date.now() / 1000);
      return storeFunding(
        rows
          .filter(
            (r) =>
              r.symbol === "BTCUSDT" &&
              seconds(r.fundingTime) <= received &&
              finite(r.fundingRate) != null,
          )
          .map((r) => ({
            t: seconds(r.fundingTime),
            rate: Number(r.fundingRate),
            intervalHours: null,
            availableAt: received,
            availability: "received" as const,
            rawRef: "rest:fundingRate; historical interval unknown",
          })),
      );
    });
    if (process.env.PMI_ARCHIVE_ENABLED === "1") {
      const { backfillBatch } = await import("./backfill.ts");
      await backfillBatch();
    }
    const { recordLatestEvent } = await import("./events.ts");
    recordLatestEvent(Math.floor(Date.now() / 1000));
    return { results };
  } finally {
    getDb()
      .prepare("DELETE FROM pmi_locks WHERE name='sync' AND owner=?")
      .run(owner);
  }
}
const global = globalThis as typeof globalThis & {
  __pmiTimer?: NodeJS.Timeout;
  __pmiBusy?: boolean;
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
  void run();
  global.__pmiTimer = setInterval(run, 15 * 60_000);
  global.__pmiTimer.unref();
}
