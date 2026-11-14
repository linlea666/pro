// Entry point: node --experimental-strip-types src/main.ts (configuration from the environment, see README).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Collector } from "./collector.ts";
import { loadConfig, type Config } from "./config.ts";
import { openDb } from "./db.ts";
import { EventStore, StreamHub } from "./events.ts";
import { Limiter } from "./limiter.ts";
import { errText, log } from "./log.ts";
import { Marks } from "./marks.ts";
import { createServer, makeHandler } from "./server.ts";
import { makeCall } from "./upstream.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
let build = "";
try {
  build = fs.readFileSync(path.join(root, ".version"), "utf8").trim();
} catch {
  // not deployed through deploy/relay.sh
}
const version = build ? `${pkg.version}+${build}` : pkg.version;

let cfg: Config;
try {
  cfg = loadConfig();
} catch (e) {
  log("error", "配置错误", { err: errText(e) });
  process.exit(2);
}

fs.mkdirSync(path.dirname(path.resolve(cfg.dbPath)), { recursive: true });
const db = openDb(cfg.dbPath);
const events = new EventStore(db);
const marks = new Marks(cfg.markUrl);
const limiter = new Limiter(cfg.maxRps);
const collector = new Collector({ db, call: makeCall(cfg.upstreamBase), limiter, marks, events });
const hub = new StreamHub(events, () => ({ tracking: collector.tracking().length, upstream_ok_ms: collector.upstreamOkMs }));
const server = createServer(makeHandler({ cfg, db, collector, hub, version }), cfg.tlsCert, cfg.tlsKey);

marks.start();
collector.start();
server.listen(cfg.port, cfg.host, () => {
  log("info", "插件已启动", {
    version,
    listen: `${cfg.tlsCert ? "https" : "http"}://${cfg.host}:${cfg.port}`,
    db: cfg.dbPath,
    max_rps: cfg.maxRps,
    allow_ips: cfg.allowIps.length,
    tracking: collector.tracking().length,
  });
});

let stopping = false;
function shutdown(sig: string): void {
  if (stopping) return;
  stopping = true;
  log("info", "正在停止", { signal: sig });
  collector.stop();
  marks.stop();
  hub.closeAll();
  server.close();
  server.closeAllConnections();
  setTimeout(() => {
    db.close();
    process.exit(0);
  }, 300).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => log("error", "未处理的异常", { err: errText(e) }));
