import { getDb } from "../server/db.ts";
import type { Observation, Bar, Funding } from "./types.ts";
export function storeMetrics(rows: Observation[]) {
  const d = getDb();
  const ins = d.prepare(
    "INSERT OR IGNORE INTO pmi_metrics VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const old = d.prepare(
    "SELECT value,long_share,short_share FROM pmi_metrics WHERE source=? AND symbol=? AND metric=? AND period_sec=? AND observed_at=? AND origin=?",
  );
  const rev = d.prepare(
    "INSERT OR IGNORE INTO pmi_revisions(kind,key,old_data,new_data,received_at) VALUES (?,?,?,?,?)",
  );
  return d.transaction(() => {
    let n = 0;
    for (const r of rows) {
      const key = [r.source, r.symbol, r.metric, r.period, r.t, r.origin];
      const before = old.get(...key) as { value: number } | undefined;
      if (before && before.value !== r.value)
        rev.run(
          "metric",
          JSON.stringify(key),
          JSON.stringify(before),
          JSON.stringify(r),
          Math.floor(Date.now() / 1000),
        );
      const other = d
        .prepare(
          "SELECT value,origin FROM pmi_metrics WHERE source=? AND symbol=? AND metric=? AND period_sec=? AND observed_at=? AND origin!=?",
        )
        .all(...key) as { value: number; origin: string }[];
      for (const x of other)
        if (x.value !== r.value)
          rev.run(
            "rest-archive",
            JSON.stringify(key.slice(0, 5)),
            JSON.stringify(x),
            JSON.stringify(r),
            Math.floor(Date.now() / 1000),
          );
      n += ins.run(
        r.source,
        r.symbol,
        r.metric,
        r.period,
        r.t,
        r.availableAt,
        Math.floor(Date.now() / 1000),
        r.value,
        r.long ?? null,
        r.short ?? null,
        r.metric === "oi" ? "BTC" : r.metric === "oiUsd" ? "USD" : "ratio",
        r.origin,
        r.quality,
        r.availability,
        1,
        r.rawRef,
      ).changes;
    }
    return n;
  })();
}
export function storeBars(rows: Bar[]) {
  const d = getDb(),
    q = d.prepare(
      "INSERT OR IGNORE INTO pmi_bars VALUES (?,'BTCUSDT',3600,?,?,?,?,?,?,?,?,?,?)",
    );
  return d.transaction(() => {
    let n = 0;
    for (const b of rows)
      n += q.run(
        b.source,
        b.t,
        b.o,
        b.h,
        b.l,
        b.c,
        b.v,
        b.tbv,
        b.availableAt,
        b.availability,
        b.rawRef,
      ).changes;
    return n;
  })();
}
export function storeFunding(rows: Funding[]) {
  const d = getDb(),
    q = d.prepare("INSERT OR IGNORE INTO pmi_funding VALUES (?,?,?,?,?,?)");
  return d.transaction(() => {
    let n = 0;
    for (const f of rows)
      n += q.run(
        f.t,
        f.rate,
        f.intervalHours,
        f.availableAt,
        f.availability,
        f.rawRef,
      ).changes;
    return n;
  })();
}
export function syncState(key: string, status: string, detail: unknown) {
  getDb()
    .prepare(
      "INSERT INTO pmi_sync_state VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,detail=excluded.detail",
    )
    .run(key, status, Math.floor(Date.now() / 1000), JSON.stringify(detail));
}
