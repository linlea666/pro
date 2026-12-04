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
  const other = d.prepare(
    "SELECT value,origin FROM pmi_metrics WHERE source=? AND symbol=? AND metric=? AND period_sec=? AND observed_at=? AND origin!=?",
  );
  const rev = d.prepare(
    "INSERT OR IGNORE INTO pmi_revisions(kind,key,old_data,new_data,received_at) VALUES (?,?,?,?,?)",
  );
  return d.transaction(() => {
    let n = 0;
    const now = Math.floor(Date.now() / 1000);
    for (const r of rows) {
      const key = [r.source, r.symbol, r.metric, r.period, r.t, r.origin];
      const before = old.get(...key) as { value: number } | undefined;
      if (before && before.value !== r.value)
        rev.run(
          "metric",
          JSON.stringify(key),
          JSON.stringify(before),
          JSON.stringify(r),
          now,
        );
      for (const x of other.all(...key) as { value: number; origin: string }[])
        if (x.value !== r.value)
          rev.run(
            "rest-archive",
            JSON.stringify(key.slice(0, 5)),
            JSON.stringify(x),
            JSON.stringify(r),
            now,
          );
      n += ins.run(
        r.source,
        r.symbol,
        r.metric,
        r.period,
        r.t,
        r.availableAt,
        now,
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
    if (n) touchRevision();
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
    if (n) touchRevision();
    return n;
  })();
}
/**
 * A settlement rate never changes once it is settled, but its interval can still be learned later: a REST row
 * arrives without one and the archive row (or a derived neighbour gap) supplies it. Archive values win, REST
 * only fills what is missing, and every difference is written to pmi_revisions.
 */
export function storeFunding(rows: Funding[]) {
  const d = getDb(),
    ins = d.prepare("INSERT INTO pmi_funding VALUES (?,?,?,?,?,?)"),
    upd = d.prepare(
      "UPDATE pmi_funding SET rate=?,interval_hours=?,available_at=?,availability=?,raw_ref=? WHERE t=?",
    ),
    old = d.prepare(
      "SELECT rate,interval_hours intervalHours,available_at availableAt,availability,raw_ref rawRef FROM pmi_funding WHERE t=?",
    ),
    rev = d.prepare(
      "INSERT OR IGNORE INTO pmi_revisions(kind,key,old_data,new_data,received_at) VALUES (?,?,?,?,?)",
    );
  return d.transaction(() => {
    let n = 0;
    const now = Math.floor(Date.now() / 1000);
    for (const f of rows) {
      const before = old.get(f.t) as
        | {
            rate: number;
            intervalHours: number | null;
            availableAt: number;
            availability: string;
            rawRef: string;
          }
        | undefined;
      if (!before) {
        ins.run(
          f.t,
          f.rate,
          f.intervalHours,
          f.availableAt,
          f.availability,
          f.rawRef,
        );
        n++;
        continue;
      }
      // A settled rate never changes, but a source that disagrees with what is stored must stay visible.
      if (f.rate !== before.rate)
        rev.run(
          "funding-rate",
          JSON.stringify([f.t]),
          JSON.stringify({ rate: before.rate }),
          JSON.stringify({ rate: f.rate, rawRef: f.rawRef }),
          now,
        );
      const archiveWins =
        f.availability === "estimated" && before.availability !== "estimated";
      const merged = archiveWins
        ? {
            rate: f.rate,
            intervalHours: f.intervalHours ?? before.intervalHours,
            availableAt: f.availableAt,
            availability: "estimated" as const,
          }
        : {
            rate: before.rate,
            intervalHours: before.intervalHours ?? f.intervalHours,
            availableAt: before.availableAt,
            availability: before.availability as Funding["availability"],
          };
      const rawRef = before.rawRef.includes(f.rawRef)
        ? before.rawRef
        : `${before.rawRef} | ${f.rawRef}`;
      if (
        merged.rate === before.rate &&
        merged.intervalHours === before.intervalHours &&
        merged.availableAt === before.availableAt &&
        merged.availability === before.availability
      )
        continue;
      if (merged.intervalHours !== before.intervalHours)
        rev.run(
          "funding-interval",
          JSON.stringify([f.t]),
          JSON.stringify({ intervalHours: before.intervalHours }),
          JSON.stringify({ intervalHours: merged.intervalHours, rawRef: f.rawRef }),
          now,
        );
      upd.run(
        merged.rate,
        merged.intervalHours,
        merged.availableAt,
        merged.availability,
        rawRef,
        f.t,
      );
      n++;
    }
    if (n) touchRevision();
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

function touchRevision() {
  getDb()
    .prepare(
      "INSERT INTO pmi_sync_state VALUES ('data:revision','ok',?,'1') ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at,detail=CAST(CAST(pmi_sync_state.detail AS INTEGER)+1 AS TEXT)",
    )
    .run(Math.floor(Date.now() / 1000));
}
