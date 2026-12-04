import { getDb } from "../server/db.ts";
import type { RawInput, Observation, Bar, Funding } from "./types.ts";
/** Raw-only adapter: no legacy analyses or fallback exchanges. Indexed, bounded reads. */
export function readRaw(from: number, to: number, hourly = false): RawInput {
  const d = getDb();
  const metricSql = hourly
    ? `SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY metric,origin,((observed_at+3599)/3600) ORDER BY observed_at DESC) rn
       FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? AND metric IN ('allRatio','topAccountRatio','topPositionRatio','oi')
       ) WHERE rn=1 ORDER BY observed_at,origin`
    : "SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? ORDER BY observed_at,origin";
  const metrics = d.prepare(metricSql).all(from, to) as Observation[];
  const bars = (source: string) =>
    d
      .prepare(
        "SELECT source,t,o,h,l,c,v,tbv,available_at availableAt,availability,raw_ref rawRef FROM pmi_bars WHERE source=? AND symbol='BTCUSDT' AND period_sec=3600 AND t>=? AND t<=? ORDER BY t",
      )
      .all(source, from - 32 * 86400, to) as Bar[];
  const funding = d
    .prepare(
      "SELECT t,rate,interval_hours intervalHours,available_at availableAt,availability,raw_ref rawRef FROM pmi_funding WHERE t>=? AND t<=? ORDER BY t",
    )
    .all(from - 90 * 86400, to) as Funding[];
  return {
    metrics,
    perp: bars("binance-futures"),
    spot: bars("binance-spot"),
    funding,
  };
}
export function dataHealth() {
  const d = getDb();
  return {
    scope: "BTCUSDT / 本地数据库，非生产审计",
    metrics: d
      .prepare(
        "SELECT metric,origin,MIN(observed_at) first,MAX(observed_at) last,COUNT(*) n FROM pmi_metrics GROUP BY metric,origin",
      )
      .all(),
    bars: d
      .prepare(
        "SELECT source,MIN(t) first,MAX(t) last,COUNT(*) n FROM pmi_bars GROUP BY source",
      )
      .all(),
    funding: d
      .prepare("SELECT MIN(t) first,MAX(t) last,COUNT(*) n FROM pmi_funding")
      .get(),
    failures: d
      .prepare(
        "SELECT key,status,updated_at,detail FROM pmi_sync_state WHERE status!='ok' ORDER BY updated_at DESC LIMIT 12",
      )
      .all(),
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
