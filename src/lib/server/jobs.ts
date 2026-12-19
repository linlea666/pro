import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dbPath, getDb } from "./db.ts";
import { env } from "./env.ts";
import { logger } from "./log.ts";
import { getSetting, getState, setState } from "./settings.ts";
import { sourceSummary } from "./health.ts";
import { archiveWeek, weekLabel, weekStart } from "./archive.ts";
import { raiseAlert, sendDigest } from "./alert.ts";

/**
 * In-process scheduler. Runs a tick every 10 minutes; each job records when it
 * last ran in the settings table, so restarts don't repeat or skip work.
 */

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

function due(key: string, every: number) {
  const last = Number(getState(`job.${key}`) || 0);
  return Date.now() - last >= every;
}
const done = (key: string) => setState(`job.${key}`, String(Date.now()));

export function dbSizeMB(): number {
  let total = 0;
  for (const f of [dbPath(), `${dbPath()}-wal`]) {
    try {
      total += fs.statSync(/*turbopackIgnore: true*/ f).size;
    } catch {}
  }
  return Math.round((total / 1024 / 1024) * 10) / 10;
}

export function cleanupLogs(): { byAge: number; bySize: number } {
  const d = getDb();
  const days = getSetting("log.retentionDays");
  const cutoff = Date.now() - days * DAY;
  const byAge = d.prepare("DELETE FROM logs WHERE ts < ?").run(cutoff).changes;
  // over the size cap: drop the oldest debug/info rows in batches
  let bySize = 0;
  const cap = getSetting("log.maxDbMB");
  for (let k = 0; k < 20 && dbSizeMB() > cap; k++) {
    const n = d.prepare("DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE level IN ('debug','info') ORDER BY id LIMIT 50000)").run().changes;
    bySize += n;
    d.pragma("wal_checkpoint(TRUNCATE)");
    if (n === 0) break;
  }
  d.pragma("optimize");
  return { byAge, bySize };
}

export async function backupNow(label = "auto"): Promise<string> {
  const dir = path.join(/*turbopackIgnore: true*/ env.dataDir, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const file = path.join(dir, `${label}-${stamp}.db`);
  await getDb().backup(file);
  // keep the newest N automatic backups
  const keep = getSetting("backup.keepDaily");
  const autos = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${label}-`) && f.endsWith(".db"))
    .sort()
    .reverse();
  for (const f of autos.slice(keep)) fs.rmSync(path.join(dir, f));
  return file;
}

async function tick() {
  const busy = globalThis as { __slJobBusy?: boolean };
  try {
    if (due("hourlySummary", HOUR)) {
      const s = sourceSummary(1);
      if (Object.keys(s).length) logger.info("system", "数据源小时汇总", { sources: s });
      const { precomputeStats } = await import("./precompute.ts");
      const pre = precomputeStats();
      if (pre.runs) logger.info("engine", "预计算状态", { ...pre });
      // passes run every minute: none finished in 30 minutes means it is stalled (10-21 it sat for hours unnoticed)
      if (pre.lastRunAt && getSetting("precompute.enabled") && Date.now() - pre.lastRunAt > 30 * 60_000) {
        const ctx = { 上次完成: new Date(pre.lastRunAt).toISOString(), 当前: pre.current ?? "无", 开始于: pre.currentSince ? new Date(pre.currentSince).toISOString() : "无" };
        logger.error("engine", "预计算 30 分钟没有完成一轮", ctx);
        raiseAlert("job", "预计算 30 分钟没有完成一轮", ctx);
      }
      const mem = process.memoryUsage();
      logger.info("system", "进程状态", { rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576), uptimeMin: Math.round(process.uptime() / 60), dbMB: dbSizeMB() });
      const cap = getSetting("log.maxDbMB");
      if (dbSizeMB() > cap * 0.9) raiseAlert("db", "数据库接近或超过容量上限", { 当前: `${dbSizeMB()} MB`, 上限: `${cap} MB` });
      done("hourlySummary");
    }
    if (due("cleanup", DAY)) {
      const t = Date.now();
      const r = cleanupLogs();
      const { pruneStoredKlines } = await import("../data/klines.ts");
      const klines = pruneStoredKlines();
      const { pruneEvents } = await import("./events.ts");
      const events = pruneEvents();
      logger.info("system", "日志清理完成", { ...r, prunedKlines: klines, prunedEvents: events, retentionDays: getSetting("log.retentionDays"), durationMs: Date.now() - t });
      done("cleanup");
    }
    if (getSetting("log.weeklyArchive")) {
      // archive the last completed week once
      const lastWeek = weekStart(weekStart(Date.now()) - 1);
      const label = weekLabel(lastWeek);
      if (getState("job.archivedWeek") !== label) {
        const r = await archiveWeek(lastWeek);
        logger.info("system", `日志周归档完成 ${label}`, { rows: r.rows, file: path.basename(r.file) });
        setState("job.archivedWeek", label);
      }
    }
    // long candle history: every tick until it reaches the retention targets, then a hole check every 6 hours
    if (getState("job.historyComplete") !== "1" || due("history", 6 * HOUR)) {
      const { syncHistory } = await import("../data/history.ts");
      const r = await syncHistory();
      setState("job.historyComplete", r.complete ? "1" : "0");
      if (r.requests || r.error) logger[r.error ? "warn" : "info"]("datasource", r.complete ? "K 线历史已补齐" : "K 线历史补充中", { ...r });
      done("history");
    }
    // mark-price bars for research (stop hits on the mark price): kept current daily once complete
    if (getState("job.markHistoryComplete") !== "1" || due("markHistory", DAY)) {
      const { syncHistory } = await import("../data/history.ts");
      const { MARK_SOURCE } = await import("../data/klines.ts");
      const r = await syncHistory({ source: MARK_SOURCE, budgetMs: 30_000 });
      setState("job.markHistoryComplete", r.complete ? "1" : "0");
      if (r.error) logger.warn("datasource", "标记价格历史补充失败", { ...r });
      done("markHistory");
    }
    // older open interest from Binance's public archive (the live API keeps 30 days): every tick until done, then daily
    if (getState("job.oiArchiveComplete") !== "1" || due("oiArchive", DAY)) {
      const { syncOpenInterestArchive } = await import("../data/archive.ts");
      const r = await syncOpenInterestArchive();
      setState("job.oiArchiveComplete", r.complete ? "1" : "0");
      if (r.error) logger.warn("datasource", "持仓量归档下载失败，下次继续", { ...r });
      else if (r.days) logger.info("datasource", r.complete ? "持仓量归档已补齐" : "持仓量归档补充中", { ...r });
      done("oiArchive");
    }
    // funding settlements and hourly open interest
    if (due("perp", HOUR - 60_000)) {
      const { syncPerpHistory } = await import("../data/perp.ts");
      const r = await syncPerpHistory();
      if (r.error) logger.warn("datasource", "资金费率 / 持仓量更新失败", r);
      else if (r.funding || r.openInterest) logger.debug("datasource", "资金费率 / 持仓量已更新", r);
      done("perp");
    }
    // daily spot valuation inputs (Coin Metrics price / supply / MVRV, Fear & Greed) for the 现货囤币 page
    if (due("spotDaily", 6 * HOUR)) {
      const { syncSpotDaily } = await import("../data/spot.ts");
      const r = await syncSpotDaily();
      // failures are logged and alerted inside
      if (!r.error && (r.cmDays || r.fngDays)) logger[r.cmDays > 10 ? "info" : "debug"]("datasource", "现货估值数据已更新", { ...r });
      done("spotDaily");
    }
    // the ETF 买盘 page: daily ETF flows (the file is small; hourly, so a new session — TFTC adds it at 10:00 UTC —
    // reaches the flow alert within the hour), and the hourly Coinbase / Binance / USDT closes behind the premarket
    // premium (back to 2024 the first time)
    const flowsEmpty = !getDb().prepare("SELECT 1 FROM etf_flows LIMIT 1").get();
    if (flowsEmpty || due("etfFlows", HOUR - 60_000)) {
      const { syncEtfFlows, flowsBehind } = await import("../data/flows.ts");
      const r = await syncEtfFlows();
      // failures are logged and alerted inside
      if (!r.error && (r.added || r.revised)) logger.info("datasource", "ETF 流入数据已更新", { ...r });
      // the source answering but not moving on is a failure too (one alert per stuck day)
      const behind = flowsBehind(r.lastDay, Date.now() / 1000);
      if (!r.error && behind >= 2 && getState("flowsStaleFor") !== r.lastDay) {
        setState("flowsStaleFor", r.lastDay ?? "");
        raiseAlert("datasource", "ETF 流入数据没有更新", { 最新交易日: r.lastDay, 落后交易日: behind });
      }
      // every round, not only when a day was added: right after the alert is switched on the first round only records
      if (!r.error) {
        const { runFlowAlerts } = await import("./flowalert.ts");
        await runFlowAlerts().catch((e) => logger.error("system", "ETF 流向提醒执行失败", { error: e }));
      }
      done("etfFlows");
    }
    // 稳定币供应（ETF 买盘页一行，E49）：每 6 小时，第一次立刻
    if (!getState("stable.daily") || due("stablecoins", 6 * HOUR)) {
      const { syncStablecoins } = await import("../data/stablecoins.ts");
      const r = await syncStablecoins();
      // failures are logged and alerted inside
      if (!r.error) logger.debug("datasource", "稳定币供应已更新", { ...r });
      done("stablecoins");
    }
    if (getState("job.premiumComplete") !== "1" || due("premiumHourly", HOUR - 60_000)) {
      const { syncPremiumHourly } = await import("../data/flows.ts");
      const r = await syncPremiumHourly({ budgetMs: 60_000 });
      setState("job.premiumComplete", r.complete ? "1" : "0");
      if (!r.error && r.requests > 3) logger.info("datasource", r.complete ? "溢价历史已补齐" : "溢价历史补充中", { ...r });
      done("premiumHourly");
    }
    // stop-loss calibration: weekly, and right away on a fresh install
    const calibEmpty = !getDb().prepare("SELECT 1 FROM risk_calib LIMIT 1").get();
    if (calibEmpty || due("riskCalib", 7 * DAY)) {
      const { runCalibration } = await import("./riskcalib.ts");
      busy.__slJobBusy = true;
      const r = await runCalibration().finally(() => (busy.__slJobBusy = false));
      logger.info("engine", "止损参考校准完成", r);
      done("riskCalib");
    }
    // the traffic light's track record, filled in small batches: every tick while there is a backlog, then hourly
    if (getState("job.scorecardBacklog") === "1" || due("scorecard", HOUR - 60_000)) {
      const { runScorecard } = await import("./scorecard.ts");
      busy.__slJobBusy = true;
      const r = await runScorecard().finally(() => (busy.__slJobBusy = false));
      setState("job.scorecardBacklog", r.remaining > 0 ? "1" : "0");
      if (r.added) logger.info("engine", "信号灯成绩单更新", r);
      done("scorecard");
    }
    // research reports: weekly, once the long history is in place. A failed run is not retried every tick;
    // it alerts, and `signallight research` reruns it by hand.
    if (!g.__slResearch && !g.__slRangeChild && getState("job.historyComplete") === "1" && due("research", 7 * DAY)) {
      g.__slResearch = true;
      busy.__slJobBusy = true;
      try {
        await runResearchChild();
      } finally {
        busy.__slJobBusy = false;
        g.__slResearch = false;
        done("research");
      }
    }
    if (due("digest", DAY)) {
      const s = sourceSummary(24);
      const extra = [
        ...Object.entries(s).map(([name, x]) => `数据源 ${name}：成功率 ${x.successRate ?? "—"}%，平均 ${x.avgMs} 毫秒`),
        `数据库 ${dbSizeMB()} MB`,
        `K 线历史${getState("job.historyComplete") === "1" ? "已补齐" : "补充中"}`,
      ];
      await sendDigest(extra).catch((e) => logger.warn("system", "每日摘要发送失败", { error: (e as Error).message }));
      done("digest");
    }
    if (due("backup", DAY)) {
      const file = await backupNow("auto");
      logger.info("system", "数据库自动备份完成", { file: path.basename(file), dbMB: dbSizeMB() });
      done("backup");
    }
  } catch (e) {
    logger.error("system", "定时任务执行失败", { error: e });
    raiseAlert("job", "定时任务执行失败", { 错误: (e as Error).message });
  }
}

const g = globalThis as unknown as { __slJobs?: NodeJS.Timeout; __slResearch?: boolean; __slRangeChild?: boolean };

const RESEARCH_HEAP_MB = 768;
const RESEARCH_TIMEOUT_MS = 60 * 60_000;

/**
 * The weekly research reads years of candles per series; in the site process that competed with
 * precompute for the heap and the event loop (10-21 precompute stalled for hours while it ran).
 * A child process with its own heap limit saves the reports and logs the summary itself.
 */
function runResearchChild(): Promise<void> {
  const cli = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "cli.ts");
  const args = [`--max-old-space-size=${RESEARCH_HEAP_MB}`, "--no-warnings", "--experimental-strip-types", cli, "research-job"];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"], env: process.env });
    const timer = setTimeout(() => child.kill("SIGKILL"), RESEARCH_TIMEOUT_MS);
    const fail = (ctx: Record<string, unknown>) => {
      ctx = { ...ctx, 用时秒: Math.round((Date.now() - t0) / 1000) };
      logger.error("engine", "研究子进程失败", ctx);
      raiseAlert("job", "每周研究没有完成", ctx);
    };
    child.on("error", (e) => {
      clearTimeout(timer);
      fail({ 错误: e.message });
      resolve();
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail({ 退出码: code, 信号: signal });
      resolve();
    });
  });
}

export function startJobs() {
  if (g.__slJobs) return;
  getDb();
  import("../pmi/sync.ts").then(m => m.startPmi()).catch(e => logger.error("system", "PMI 启动失败", { error: e }));
  logger.info("system", "服务启动", { version: env.version, node: process.version, pid: process.pid, dataDir: env.dataDir });
  process.on("unhandledRejection", (r) => logger.error("system", "未处理的 Promise 拒绝", { error: r }));
  process.on("uncaughtException", (e) => logger.error("system", "未捕获的异常", { error: e }));
  setTimeout(tick, 15_000);
  import("./precompute.ts").then((m) => m.startPrecompute()).catch((e) => logger.error("system", "预计算启动失败", { error: e }));
  import("./watchalert.ts").then((m) => m.startWatchAlerts()).catch((e) => logger.error("system", "盯盘提醒启动失败", { error: e }));
  import("./scenarioalert.ts").then(m => m.startScenarioAlerts()).catch(e => logger.error("system", "博主预案提醒启动失败", { error: e }));
  import("./rollalert.ts").then((m) => m.startRollAlerts()).catch((e) => logger.error("system", "滚仓提醒启动失败", { error: e }));
  import("./rangejob.ts").then((m) => m.startRangeJobs()).catch((e) => logger.error("system", "震荡智能后台启动失败", { error: e }));
  import("../data/flows.ts").then((m) => m.startPremiumSampler()).catch((e) => logger.error("system", "溢价采样启动失败", { error: e }));
  import("./liqjob.ts").then((m) => m.startLiqJobs()).catch((e) => logger.error("system", "清算地图后台启动失败", { error: e }));
  import("./forward.ts").then((m) => m.startForward()).catch((e) => logger.error("system", "前瞻记录启动失败", { error: e }));
  g.__slJobs = setInterval(tick, 10 * 60 * 1000);
  g.__slJobs.unref?.();
}
