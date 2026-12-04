import { getDb } from "../server/db.ts";
import { readState } from "./states.ts";
import { evidence } from "./evidence.ts";
import { RULES } from "./rules.ts";
/**
 * Writes only state transitions. INSERT OR IGNORE keeps prior evidence immutable. Reads the stored hourly
 * state; when the hourly job has not produced this hour yet it writes nothing rather than recomputing the
 * whole window inside the 15-minute sync.
 */
export function recordLatestEvent(asOf: number) {
  const d = getDb(),
    stored = readState(asOf);
  if (!stored) return false;
  const signature = JSON.stringify({
    primary: stored.state.primary,
    tags: stored.state.tags,
    confirmed: stored.state.confirmedReversal,
  });
  const old = d
    .prepare(
      "SELECT data FROM pmi_events WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(RULES.version) as { data: string } | undefined;
  if (old && JSON.parse(old.data).signature === signature) return false;
  d.prepare("INSERT OR IGNORE INTO pmi_events VALUES (?,?,?,?)").run(
    RULES.version,
    stored.frame.asOf,
    stored.inputHash,
    JSON.stringify({
      signature,
      asOf: stored.frame.asOf,
      state: stored.state,
      evidence: evidence(stored.frame, stored.state),
      missing: stored.frame.missing,
    }),
  );
  return true;
}
