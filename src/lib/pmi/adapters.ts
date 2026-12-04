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
 * Source priority for one hourly sample: an archive row wins for an hour that already has one, and REST rows
 * only fill hours the archive has not reached. Both stay in the database and the row that was used carries
 * its own origin, so one series never silently mixes the two sources.
 */
export function readRaw(from: number, to: number, hourly = false): RawInput {
  const d = getDb();
  const metricSql = hourly
    ? `SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY metric,((observed_at+3599)/3600) ORDER BY (origin='archive') DESC, observed_at DESC) rn
       FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? AND metric IN ('allRatio','topAccountRatio','topPositionRatio','oi')
       ) WHERE rn=1 ORDER BY observed_at`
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
type Health = ReturnType<typeof scanHealth>;
let health: Health | null = null,
  healthAt = 0;
/** Aggregating 1.1M rows on every request is the single most expensive read on the page; 60 seconds is plenty. */
export function dataHealth() {
  if (health && Date.now() - healthAt < 60_000) return health;
  health = scanHealth();
  healthAt = Date.now();
  return health;
}
export function resetDataHealth() {
  health = null;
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
