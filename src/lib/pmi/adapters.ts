import { getDb } from "../server/db.ts";
import type { RawInput, Observation, Bar, Funding } from "./types.ts";
/**
 * Hourly bars only, with the same 32-day warm-up range readRaw() uses. The dashboard needs the price
 * background and nothing else: pulling the metric rows as well made every request scan the whole metrics
 * table (1.1M rows, about 4.5 s on this machine) for data it never read.
 */
export function readBars(source: string, from: number, to: number): Bar[] {
  return getDb()
    .prepare(
      "SELECT source,t,o,h,l,c,v,tbv,available_at availableAt,availability,raw_ref rawRef FROM pmi_bars WHERE source=? AND symbol='BTCUSDT' AND period_sec=3600 AND t>=? AND t<=? ORDER BY t",
    )
    .all(source, from - 32 * 86400, to) as Bar[];
}

/** Settlement rates only, with the same 90-day warm-up range readRaw() uses. */
export function readFunding(from: number, to: number): Funding[] {
  return getDb()
    .prepare(
      "SELECT t,rate,interval_hours intervalHours,available_at availableAt,availability,raw_ref rawRef FROM pmi_funding WHERE t>=? AND t<=? ORDER BY t",
    )
    .all(from - 90 * 86400, to) as Funding[];
}

/**
 * Raw-only adapter: no legacy analyses or fallback exchanges. Indexed, bounded reads.
 *
 * Source priority: within one 15-minute slot an archive row wins over a REST row. Both stay in the database
 * and the row that was used carries its own origin, so one series never silently mixes the two sources.
 *
 * The hourly reduction only drops rows no frame can use, and never decides availability itself: that is
 * computeFrames()' job, at each decision time. Within an hour it keeps the latest archive slot (an archive
 * row is available at slot + delay, so it is usable by every frame that can reach it) plus every REST row
 * after it, because a REST row is known only from its receipt time and the newest one may not be known yet
 * at the decision time while an earlier one is (pmi-btc-1.0.0 kept only the newest row and lost the hour).
 */
export function readRaw(from: number, to: number, hourly = false): RawInput {
  const d = getDb();
  const metricSql = hourly
    ? `WITH slot AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY metric,observed_at ORDER BY (origin='archive') DESC) rn
         FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? AND metric IN ('allRatio','topAccountRatio','topPositionRatio','oi')
       ), hour AS (
         SELECT *, MAX(CASE WHEN origin='archive' THEN observed_at END) OVER (PARTITION BY metric,((observed_at+3599)/3600)) archived
         FROM slot WHERE rn=1
       )
       SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef
       FROM hour WHERE (origin='archive' AND observed_at=archived) OR (origin!='archive' AND (archived IS NULL OR observed_at>archived))
       ORDER BY observed_at`
    : "SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? ORDER BY observed_at,origin";
  const metrics = d.prepare(metricSql).all(from, to) as Observation[];
  const funding = readFunding(from, to);
  return {
    metrics,
    perp: readBars("binance-futures", from, to),
    spot: readBars("binance-spot", from, to),
    funding,
  };
}
export type Health = ReturnType<typeof scanHealth> & { scannedAt: number };
/**
 * The coverage summary the page and the admin panel show. Aggregating 1.1M metric rows takes seconds and
 * better-sqlite3 is synchronous, so a scan inside a request blocked every page of the site once a minute;
 * the hourly state job (a child process) scans and stores it, and requests only read the stored copy.
 */
export function dataHealth(): Health | null {
  const row = getDb()
    .prepare("SELECT detail FROM pmi_sync_state WHERE key='data:health'")
    .get() as { detail: string } | undefined;
  return row ? (JSON.parse(row.detail) as Health) : null;
}
/** Scan now and store the result. Heavy: the state job and the command line call it, never a request. */
export function refreshDataHealth(): Health {
  const health = { ...scanHealth(), scannedAt: Math.floor(Date.now() / 1000) };
  getDb()
    .prepare(
      "INSERT INTO pmi_sync_state VALUES ('data:health','ok',?,?) ON CONFLICT(key) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,detail=excluded.detail",
    )
    .run(health.scannedAt, JSON.stringify(health));
  return health;
}
function scanHealth() {
  const d = getDb();
  return {
    scope: "BTCUSDT / 本地数据库，非生产审计",
    metrics: d
      .prepare(
        "SELECT metric,origin,MIN(observed_at) first,MAX(observed_at) last,COUNT(*) n FROM pmi_metrics GROUP BY metric,origin",
      )
      .all() as {
      metric: string;
      origin: string;
      first: number;
      last: number;
      n: number;
    }[],
    bars: d
      .prepare(
        "SELECT source,MIN(t) first,MAX(t) last,COUNT(*) n FROM pmi_bars GROUP BY source",
      )
      .all() as { source: string; first: number; last: number; n: number }[],
    funding: d
      .prepare("SELECT MIN(t) first,MAX(t) last,COUNT(*) n FROM pmi_funding")
      .get() as { first: number | null; last: number | null; n: number },
    failures: d
      .prepare(
        "SELECT key,status,updated_at,detail FROM pmi_sync_state WHERE status!='ok' ORDER BY updated_at DESC LIMIT 12",
      )
      .all() as {
      key: string;
      status: string;
      updated_at: number;
      detail: string | null;
    }[],
    revisions: (
      d.prepare("SELECT COUNT(*) n FROM pmi_revisions").get() as { n: number }
    ).n,
  };
}
export function rawBackground(asOf: number) {
  const d = getDb();
  const premium = d
    .prepare(
      "SELECT t,cb,bn,usdt FROM premium_hourly WHERE t+4500<=? AND t+4500>=? AND cb>0 AND bn>0 AND usdt>0 ORDER BY t DESC LIMIT 1",
    )
    .get(asOf, asOf - 7200) as
    { t: number; cb: number; bn: number; usdt: number } | undefined;
  // first_at is receipt, not publication. Exclude values first received after replay point.
  const etf = d
    .prepare(
      "SELECT day,first_flow flow,first_at FROM etf_flows WHERE first_at<=? ORDER BY day DESC LIMIT 1",
    )
    .get(asOf * 1000) as
    { day: string; flow: number; first_at: number } | undefined;
  return {
    premium: premium
      ? {
          ...premium,
          value: premium.cb / (premium.bn * premium.usdt) - 1,
          availability: "estimated",
        }
      : null,
    etf: etf ?? null,
    liquidations: null,
  };
}
