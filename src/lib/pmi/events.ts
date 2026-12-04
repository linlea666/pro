import { getDb } from "../server/db.ts";
import { dashboard } from "./page.ts";
import { RULES } from "./rules.ts";
/** Writes only state transitions. INSERT OR IGNORE keeps prior evidence immutable. */
export function recordLatestEvent(asOf: number) {
  const d = getDb(),
    snapshot = dashboard(asOf);
  const signature = JSON.stringify({
    primary: snapshot.state.primary,
    tags: snapshot.state.tags,
    confirmed: snapshot.state.confirmedReversal,
  });
  const old = d
    .prepare(
      "SELECT data FROM pmi_events WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(RULES.version) as { data: string } | undefined;
  if (old && JSON.parse(old.data).signature === signature) return false;
  d.prepare("INSERT OR IGNORE INTO pmi_events VALUES (?,?,?,?)").run(
    RULES.version,
    snapshot.features.asOf,
    snapshot.inputHash,
    JSON.stringify({
      signature,
      asOf: snapshot.features.asOf,
      state: snapshot.state,
      evidence: snapshot.evidence,
      missing: snapshot.missing,
    }),
  );
  return true;
}
