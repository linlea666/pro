import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { unzipSingle } from "../../src/lib/data/archive.ts";
import {
  parsePerpMetrics,
  parsePmiBars,
  parsePmiFunding,
} from "../../src/lib/data/pmi-metrics.ts";
import {
  storeMetrics,
  storeBars,
  storeFunding,
  syncState,
} from "../../src/lib/pmi/store.ts";
import { getDb } from "../../src/lib/server/db.ts";
const root = process.argv[2] ?? "data/pmi-archives";
let total = 0,
  files = 0;
for (const name of fs
  .readdirSync(root)
  .filter((x) => x.endsWith(".zip"))
  .sort()) {
  const meta = JSON.parse(
    fs.readFileSync(path.join(root, name.replace(/zip$/, "json")), "utf8"),
  );
  if (
    getDb()
      .prepare("SELECT 1 FROM pmi_sync_state WHERE key=? AND status='ok'")
      .get(meta.path)
  )
    continue;
  const buf = fs.readFileSync(path.join(root, name));
  if (createHash("sha256").update(buf).digest("hex") !== meta.sha256)
    throw new Error("archive hash mismatch");
  const csv = unzipSingle(buf);
  let count = 0;
  let detail: unknown = {};
  if (meta.path.includes("/metrics/")) {
    const parsed = parsePerpMetrics(csv, meta.sha256); // retain exact 15m samples; ZIP preserves every 5m row
    count = storeMetrics(
      parsed.rows
        .filter((r) => r.t % 900 === 0)
        .map((r) => ({ ...r, period: 900 })),
    );
    detail = {
      header: parsed.header,
      rejected: parsed.rejected,
      parsed: parsed.rows.length,
    };
  } else if (meta.path.includes("/fundingRate/"))
    count = storeFunding(parsePmiFunding(csv, meta.sha256));
  else
    count = storeBars(
      parsePmiBars(
        csv,
        meta.path.startsWith("spot/") ? "binance-spot" : "binance-futures",
        meta.sha256,
      ),
    );
  syncState(meta.path, "ok", {
    count,
    ...(detail as object),
    sha256: meta.sha256,
  });
  total += count;
  files++;
  if (files % 50 === 0) console.log({ files, total });
}
console.log({
  files,
  total,
  db: getDb().pragma("user_version", { simple: true }),
});
