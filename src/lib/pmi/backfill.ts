import { createHash } from "node:crypto";
import { getDb } from "../server/db.ts";
import { unzipSingle } from "../data/archive.ts";
import { parsePerpMetrics } from "../data/pmi-metrics.ts";
import { storeMetrics, syncState } from "./store.ts";
/** Bounded public archive batch, never invoked by an HTTP request. Exact field counts, independent cursor. */
export async function backfillBatch(
  now = Math.floor(Date.now() / 1000),
  budgetMs = 20000,
  signal?: AbortSignal,
) {
  const d = getDb(),
    deadline = Date.now() + budgetMs,
    day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10),
    newest = day(now - 2 * 86400),
    floor = "2021-01-01";
  const saved = d
    .prepare("SELECT detail FROM pmi_sync_state WHERE key='archive:cursor'")
    .get() as { detail: string } | undefined;
  let cursor = saved ? (JSON.parse(saved.detail).next as string) : newest;
  let files = 0,
    rows = 0;
  const size = d
    .prepare(
      "SELECT page_count*page_size bytes FROM pragma_page_count(),pragma_page_size()",
    )
    .get() as { bytes: number };
  const cap = Number(process.env.PMI_MAX_DB_MB ?? 1024);
  if (size.bytes > cap * 1048576)
    throw new Error("PMI DB budget exceeded; no old data deleted");
  // Recent archive recheck first; archive cursor progresses independently of the old OI completion key.
  const dates = [newest];
  while (cursor >= floor && dates.length < 5) {
    if (!dates.includes(cursor)) dates.push(cursor);
    cursor = day(Date.parse(cursor + "T00:00:00Z") / 1000 - 86400);
  }
  for (const date of dates) {
    if (signal?.aborted || Date.now() > deadline) break;
    const key = "archive:metrics:" + date;
    const existing = d
      .prepare("SELECT status,updated_at FROM pmi_sync_state WHERE key=?")
      .get(key) as { status: string; updated_at: number } | undefined;
    if (existing?.status === "ok" && now - existing.updated_at < 86400)
      continue;
    const url = `https://data.binance.vision/data/futures/um/daily/metrics/BTCUSDT/BTCUSDT-metrics-${date}.zip`;
    try {
      const requestSignal = signal
        ? AbortSignal.any([
            signal,
            AbortSignal.timeout(
              Math.max(1, Math.min(10000, deadline - Date.now())),
            ),
          ])
        : AbortSignal.timeout(
            Math.max(1, Math.min(10000, deadline - Date.now())),
          );
      const response = await fetch(url, { signal: requestSignal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > 2e6) throw new Error("archive exceeds budget");
      const check = await fetch(url + ".CHECKSUM", { signal: requestSignal });
      if (!check.ok) throw new Error("checksum unavailable");
      const hash = createHash("sha256").update(bytes).digest("hex");
      if ((await check.text()).split(/\s/)[0] !== hash)
        throw new Error("checksum mismatch");
      const parsed = parsePerpMetrics(unzipSingle(bytes), hash),
        selected = parsed.rows
          .filter((r) => r.t % 900 === 0)
          .map((r) => ({ ...r, period: 900 }));
      rows += storeMetrics(selected);
      files++;
      const counts = Object.fromEntries(
        [
          "oi",
          "oiUsd",
          "allRatio",
          "topAccountRatio",
          "topPositionRatio",
          "takerRatio",
        ].map((m) => [m, selected.filter((r) => r.metric === m).length]),
      );
      const complete = Object.values(counts).every((n) => n === 96);
      syncState(key, complete ? "ok" : "partial", {
        counts,
        rejected: parsed.rejected,
        hash,
      });
      // A successfully parsed partial day is retained as partial, rechecked on a later recent-day pass.
      if (date !== newest)
        syncState("archive:cursor", "ok", {
          next: day(Date.parse(date + "T00:00:00Z") / 1000 - 86400),
        });
    } catch (e) {
      syncState(key, "error", { error: (e as Error).message });
      if (date !== newest) syncState("archive:cursor", "error", { next: date });
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { files, rows };
}
