import { getDb } from "../server/db.ts";
import { readLive } from "./states.ts";
import { evidence } from "./evidence.ts";
import { ENGINE_VERSION } from "./rules.ts";
/**
 * Writes only state transitions, from the append-only live decisions: a recomputed or backfilled state never
 * becomes an event. INSERT OR IGNORE keeps prior evidence immutable. The state job calls this right after it
 * recorded the live decision, so the two cannot race; an hour the job did not decide on time writes nothing.
 */
export function recordLatestEvent(asOf: number) {
  const d = getDb(),
    live = readLive(asOf);
  if (!live) return false;
  const signature = JSON.stringify({
    primary: live.state.primary,
    tags: live.state.tags,
    confirmed: live.state.confirmedReversal,
  });
  const old = d
    .prepare(
      "SELECT data FROM pmi_events WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(ENGINE_VERSION) as { data: string } | undefined;
  if (old && JSON.parse(old.data).signature === signature) return false;
  return (
    d.prepare("INSERT OR IGNORE INTO pmi_events VALUES (?,?,?,?)").run(
      ENGINE_VERSION,
      live.frame.asOf,
      live.inputHash,
      JSON.stringify({
        signature,
        asOf: live.frame.asOf,
        decidedAt: live.writtenAt,
        state: live.state,
        evidence: evidence(live.frame, live.state),
        missing: live.frame.missing,
      }),
    ).changes === 1
  );
}
