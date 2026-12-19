/**
 * Server-side maintenance CLI (run through the `signallight` wrapper):
 *   migrate                       apply database migrations
 *   admin [--user NAME] [--password PASS]
 *                                 create or reset an admin; prints a generated password if none given
 *   backup [--label NAME]         back up the database now
 *   restore FILE                  replace the database with a backup (service must be stopped)
 *   info                          print database path, schema version, admin count
 *   history [--sync] [--coin BTC] [--tf 1h]
 *                                 local candle history per coin/timeframe; --sync fills it now (candles,
 *                                 taker volume, mark prices and the open-interest archive)
 *   research [--kind signals|light|levels|plans|defend|watch|patterns] [--all]
 *                                 generate the research reports, save them and print the findings (--all: every row)
 *   research-job                  the weekly run (all reports, prune, log the summary); the scheduler starts it
 *                                 as a child process
 *   reports [--all]               print the newest saved report of each kind (read-only; diagnose uses it)
 *   compare --set KEY=VALUE [--set ...] [--tf 1h] [--coin BTC] [--step 2]
 *                                 replay the traffic light with the current and the changed parameters on the
 *                                 same past moments and print both records against the random control
 *   plan [--coin BTC] [--fw 4h|1d] [--at "2026-09-23 20:00"]（4 小时节奏先打印行情导视）
 *                                 the trend map and both trading plans now, or as they stood when the bar
 *                                 opening at --at (Beijing time unless a zone is given) closed, with what came next
 *   watch [--coin BTC] [--at "2026-10-15 21:00"]
 *                                 the key-level watch now, or at the close of the 15-minute bar containing --at
 *                                 (Beijing time unless a zone is given): both sides' state, the levels, the signs
 *   timeline [--coin BTC] --from "2026-09-15" [--to "2026-10-31 08:00"] [--step 4h] [--out FILE]
 *                                 the judgment log: what the pages said at every close in that span (Beijing time),
 *                                 recomputed from closed bars: big trend and structure changes, phase changes, every
 *                                 watch turn with its outcome, triggered plans, a snapshot per --step
 *   liq [--coin BTC] [--window 7d] [--sync] [--at "2026-12-18 23:55"]
 *                                 the 清算地图: estimated liquidation clusters above / below, the 2- and 24-hour
 *                                 change split into new / swept / closed, real liquidations; --sync pulls the
 *                                 5-minute open interest first (archive when the exchange is unreachable)
 *   spot [--sync]                 BTC spot valuation for the 现货囤币 page: the rulers now, the opinion zones as prices,
 *                                 the past episodes of each zone; --sync downloads the new days first
 *   range [--coin BTC] [--tf 4h] [--advance] [--verify] [--sync-trades] [--events N]
 *                                 震荡智能：the box, the warning, the data coverage now; --advance steps it to the
 *                                 latest close first, --verify replays from the oldest checkpoint and compares the
 *                                 stored events, --sync-trades downloads the aggTrades archive (footprint) first
 *   range-job                     internal: archive backfill / recheck and cleanup; the scheduler runs it as a child
 *   pmi [--sync] [--backfill] [--states] [--import-report FILE] [--funding-from YYYY-MM-DD [--funding-to …]] [--import-funding FILE]
 *                                 合约博弈（PMI，仅 BTCUSDT）：数据覆盖、同步失败、每小时状态与研究版本；
 *                                 --sync 采一次实时数据，--backfill 补归档，--states 立刻算一次状态，
 *                                 --import-report 把本地生成的研究报告写进数据库
 *   pmi-job                      internal: compute and store the hourly states; the scheduler runs it as a child
 *   pmi-replay <unix>            internal: compute one replay point older than the state window, as a child
 *   forward [--since 2026-12-20] [--rule watch.] [--run] [--list N]
 *                                 前瞻记录：页面各处在收盘时给出的交易信号（只追加），按之后的 K 线结算：照做（跟着结构移动认错位）、
 *                                 固定 2R、持有 H 根对同期随机、1000U；--run 先按上一根 15 分钟收盘收一轮，--list 列最近 N 条
 *   flows [--sync]                the ETF 买盘 page: the latest ETF flow and its ranks, the stablecoin supply line, today's
 *                                 premarket premium Z and the Z table; --sync downloads the stablecoin supply, the flows
 *                                 and the hourly premium history first
 */
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { dbPath, getDb, migrate, SCHEMA_VERSION } from "../src/lib/server/db.ts";
import { adminCount, upsertAdmin, validatePassword } from "../src/lib/server/auth.ts";
import { backupNow } from "../src/lib/server/jobs.ts";
import type { ResearchReport } from "../src/lib/research/run.ts";
import { weekLineText } from "../src/lib/ta/weekline.ts";
import { briefText } from "../src/lib/ta/brief.ts";
import { fundingLines } from "../src/lib/ta/funding.ts";
import { againstBig, bigTrendLine, bigTrendRows, type BigTrend } from "../src/lib/ta/bigtrend.ts";

const printBig = (b: BigTrend | null) => {
  if (!b) return;
  console.log(`\n大趋势：${bigTrendLine(b)}\n  ${bigTrendRows(b).join("\n  ")}`);
};

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

function genPassword() {
  // letters + digits, always passes validatePassword
  const base = randomBytes(12).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return `${base}${(randomBytes(1)[0] % 90) + 10}a`;
}

/** One research report as the `research` command prints it: coverage, then a row per finding (all: every row). */
function printReport(r: ResearchReport, id: number, all: boolean) {
  const f = (g: { edgeR: number | null; n: number }) => (g.edgeR == null ? "    —" : `${g.edgeR >= 0 ? "+" : ""}${g.edgeR.toFixed(2)}`.padStart(5));
  console.log(`\n${r.title}（报告 #${id}，用时 ${Math.round(r.durationMs / 1000)} 秒，样本外从 ${new Date(r.holdoutFrom * 1000).toISOString().slice(0, 10)} 起）`);
  for (const c of r.coverage) console.log(`  ${c.tf}：${c.coins} 个币，${c.bars}${r.kind === "light" ? " 个时点" : " 根/币"}，${new Date((c.from ?? 0) * 1000).toISOString().slice(0, 10)} 至 ${new Date((c.to ?? 0) * 1000).toISOString().slice(0, 10)}`);
  console.log("  周期 信号                      笔数  样本内 样本外   BTC   ETH  前半  后半  q值     结论");
  for (const x of r.rows) {
    if (!all && x.verdict !== "有优势" && x.verdict !== "比随机差" && !["light", "level", "level_mfe", "exit", "entry", "behavior", "anchor", "stop", "defend", "stop2", "watch", "watch_sign", "move24", "pa"].includes(x.family)) continue;
    const c = x.cells;
    const e = x.extra ?? {};
    const watch = () => {
      const p: string[] = [];
      if (e.triggerPct != null) p.push(`触发 ${e.triggerPct}%`);
      if (e.halfwayPct != null) p.push(`接到半山腰 ${e.halfwayPct}%${e.halfwayA != null ? `（碰到就进 ${e.halfwayA}%，差 ${e.halfwayDiff} 个百分点，p ${e.halfwayP ?? "—"}，q ${e.halfwayQ ?? "—"}${e.halfwayConsistent ? "，方向一致" : "，方向不一"}）` : ""}`);
      if (e.quickStopPct != null) p.push(`24 小时内被扫 ${e.quickStopPct}%${e.quickStopA != null ? `（碰到就进 ${e.quickStopA}%）` : ""}`);
      if (e.missedPct != null) p.push(`错过 ${e.missedPct}%`);
      if (e.volRatio != null) p.push(`${e.events} 次，之后波动是平时的 ${e.volRatio} 倍`);
      if (e.unknown) p.push(`${e.unknown} 笔数据缺失未计`);
      return p.length ? `  ${p.join("  ")}  均值 ${c.is.meanR}R` : "";
    };
    const pa = () =>
      `  ${e.setups != null ? `${e.setups} 个形态、触发 ${e.triggerPct ?? "—"}%  ` : ""}${e.trades} 笔  先到 2R ${e.reach2 ?? "—"}%  6 根内被扫 ${e.quickStopPct ?? "—"}%  风险中位 ${e.riskAtrMed ?? "—"} 倍 ATR  均值 ${c.is.meanR}R`;
    const lv =
      x.family === "pa"
        ? pa()
        : x.family === "watch" || x.family === "watch_sign" || x.family === "move24"
        ? watch()
        : x.family === "level"
        ? `  刺穿 ${e.piercedPct}% 失效 ${e.brokenPct}%  均值 ${c.is.meanR}R`
        : x.family === "level_mfe"
          ? `  止损前先到 2R ${e.reach2}%（随机 ${e.reach2Ctl}%） 最远中位 ${e.mfeMedR}R  均值 ${c.is.meanR}R`
          : e.stopPct != null
            ? `  被扫 ${e.stopPct}%（${e.quickStopPct}% 在 6 根内） 先到 2R ${e.reach2}%  均值 ${c.is.meanR}R`
            : "";
    console.log(`  ${x.tf.padEnd(4)} ${x.name.padEnd(22)} ${String(c.is.n).padStart(5)} ${f(c.is)}  ${f(c.oos)} ${f(c.btc)} ${f(c.eth)} ${f(c.firstHalf)} ${f(c.secondHalf)}  ${String(x.q ?? "—").padEnd(6)}  ${x.verdict}${lv}${x.control ? `（对照：${x.control}）` : ""}`);
  }
}

async function main() {
  switch (cmd) {
    case "migrate": {
      const d = getDb(); // getDb() migrates on open
      const r = migrate(d);
      console.log(`数据库结构已是最新：v${r.to}（${dbPath()}）`);
      break;
    }
    case "admin": {
      const user = opt("user") || "admin";
      const given = opt("password");
      const password = given || genPassword();
      const bad = validatePassword(password);
      if (bad) throw new Error(bad);
      upsertAdmin(user, password);
      console.log(`管理员已就绪：用户名 ${user}`);
      if (!given) console.log(`初始密码：${password}  （登录后请到“系统设置”修改）`);
      break;
    }
    case "backup": {
      const file = await backupNow(opt("label") || "manual");
      console.log(`已备份：${file}`);
      break;
    }
    case "restore": {
      const file = rest[0];
      if (!file || !fs.existsSync(file)) throw new Error("请指定存在的备份文件");
      for (const f of [dbPath(), `${dbPath()}-wal`, `${dbPath()}-shm`]) fs.rmSync(f, { force: true });
      fs.copyFileSync(file, dbPath());
      console.log(`已从 ${file} 恢复数据库`);
      break;
    }
    case "info": {
      getDb();
      console.log(JSON.stringify({ db: dbPath(), schema: SCHEMA_VERSION, admins: adminCount() }, null, 2));
      break;
    }
    case "history": {
      const { historyCoverage, syncHistory, HISTORY_TFS } = await import("../src/lib/data/history.ts");
      const { coinIds } = await import("../src/lib/server/coins.ts");
      const coins = opt("coin") ? [opt("coin")!.toUpperCase()] : coinIds();
      const tfs = (opt("tf") ? [opt("tf")] : HISTORY_TFS) as typeof HISTORY_TFS;
      if (rest.includes("--sync")) {
        for (;;) {
          const r = await syncHistory({ coins, tfs, budgetMs: 60_000 });
          console.log(`补充 K 线：请求 ${r.requests} 次，向前补 ${r.added} 根，补缺口 ${r.filled} 根${r.error ? `，出错：${r.error}` : ""}`);
          if (r.complete || r.error || !r.requests) break;
        }
        const { MARK_SOURCE } = await import("../src/lib/data/klines.ts");
        for (;;) {
          const r = await syncHistory({ source: MARK_SOURCE, budgetMs: 60_000 });
          console.log(`标记价格：请求 ${r.requests} 次，补 ${r.added} 根，补缺口 ${r.filled} 根${r.error ? `，出错：${r.error}` : ""}`);
          if (r.complete || r.error || !r.requests) break;
        }
        const { syncOpenInterestArchive } = await import("../src/lib/data/archive.ts");
        for (;;) {
          const r = await syncOpenInterestArchive({ coins, budgetMs: 60_000, concurrency: 3 });
          console.log(`持仓量归档：请求 ${r.requests} 次，补 ${r.days} 天（${r.rows} 小时）${r.error ? `，出错：${r.error}` : ""}`);
          if (r.complete || r.error || !r.requests) break;
        }
        const { syncSpotDaily } = await import("../src/lib/data/spot.ts");
        const sp = await syncSpotDaily();
        console.log(`现货估值数据：Coin Metrics ${sp.cmDays} 天，恐惧贪婪 ${sp.fngDays} 天，最新 ${sp.lastDay ?? "—"}${sp.error ? `，出错：${sp.error}` : ""}`);
      }
      const day = (t: number | null) => (t == null ? "-" : new Date(t * 1000).toISOString().slice(0, 10));
      console.log("周期  币种   根数     最早        最新        目标        状态");
      for (const c of historyCoverage(undefined, coins, tfs)) {
        const status = !c.bars
          ? "未开始"
          : c.complete
            ? c.exchangeStart != null && c.first === c.exchangeStart
              ? "完整（交易所最早）"
              : "完整"
            : c.gaps
              ? `有 ${c.gaps} 处缺口待补`
              : c.tbvPending
                ? `补主动买入量中（还剩 ${c.tbvPending} 根）`
                : "补充中";
        const holes = c.exchangeHoles ? `，交易所缺 ${c.exchangeHoles} 段` : "";
        console.log(
          `${c.tf.padEnd(5)} ${c.coin.padEnd(6)} ${String(c.bars).padStart(6)}   ${day(c.first)}  ${day(c.last)}  ${c.target ? day(c.target) : "全部".padEnd(10)}  ${status}${holes}`,
        );
      }
      const { MARK_SERIES } = await import("../src/lib/data/history.ts");
      console.log("\n标记价格（研究用，判断止损是否真的被触发）：");
      for (const c of historyCoverage(undefined, MARK_SERIES.coins, MARK_SERIES.tfs, "binance-mark")) {
        console.log(`  ${c.tf.padEnd(4)} ${c.coin.padEnd(5)} ${String(c.bars).padStart(6)} 根  ${day(c.first)} 至 ${day(c.last)}  ${c.complete ? "完整" : "补充中"}`);
      }
      const { openInterestCoverage } = await import("../src/lib/data/archive.ts");
      console.log("\n持仓量（每小时；更早的部分来自 Binance 公开数据归档）：");
      for (const c of openInterestCoverage(coins)) {
        console.log(`  ${c.coin.padEnd(5)} ${String(c.n).padStart(6)} 小时  ${day(c.first)} 至 ${day(c.last)}  ${c.done ? "归档已补齐" : "归档补充中"}`);
      }
      break;
    }
    case "research": {
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { lightReport, saveReport, signalsReport } = await import("../src/lib/research/run.ts");
      const { levelsReport } = await import("../src/lib/research/levels.ts");
      const { plansReport } = await import("../src/lib/research/plans.ts");
      const { defendReport } = await import("../src/lib/research/defend.ts");
      const { watchReport } = await import("../src/lib/research/watch.ts");
      const { patternsReport } = await import("../src/lib/research/patterns.ts");
      const { engine, version } = currentParams();
      const kind = opt("kind");
      const reports = [];
      if (!kind || kind === "light") reports.push(lightReport(engine, { paramsVersion: version }));
      if (!kind || kind === "signals") reports.push(await signalsReport(engine, { paramsVersion: version }));
      if (!kind || kind === "levels") reports.push(await levelsReport(engine, { paramsVersion: version }));
      if (!kind || kind === "plans") reports.push(await plansReport(engine, { paramsVersion: version }));
      if (!kind || kind === "defend") reports.push(await defendReport(engine, { paramsVersion: version }));
      if (!kind || kind === "watch") reports.push(await watchReport(engine, { paramsVersion: version }));
      if (!kind || kind === "patterns") reports.push(await patternsReport(engine, { paramsVersion: version }));
      for (const r of reports) printReport(r, saveReport(r), rest.includes("--all"));
      console.log("\n优势单位 R（1R = 入场时 1 倍 ATR），已扣成本，对比同期随机对照。");
      break;
    }
    case "range": {
      const { advanceRange, currentLineage, readEvents, readSnapshot, verifyRange, RANGE_TFS } = await import("../src/lib/range/live.ts");
      const { footprintCoverage } = await import("../src/lib/data/footprint.ts");
      const { TF_SECONDS } = await import("../src/lib/types.ts");
      const coin = (opt("coin") ?? "BTC").toUpperCase();
      const tfs = (opt("tf") ? [opt("tf")] : RANGE_TFS) as import("../src/lib/types.ts").Timeframe[];
      const bj = (t: number | null) => (t == null ? "—" : new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " "));
      const fp = (x: number | null | undefined) => (x == null ? "—" : x >= 1000 ? x.toFixed(1) : String(Math.round(x * 100) / 100));
      if (rest.includes("--sync-trades")) {
        const { syncFootprintArchive } = await import("../src/lib/server/rangejob.ts");
        const r = await syncFootprintArchive(coin, { budgetMs: 6 * 3600_000 });
        console.log(`逐笔归档：${r.days} 天，修订 ${r.revised} 根，对账 ${r.reconciled} 根（超出 1% 的 ${r.mismatched} 根），归档缺 ${r.missing.join("、") || "无"}，${Math.round(r.ms / 1000)} 秒`);
      }
      if (rest.includes("--backtest")) {
        const { runBacktest } = await import("../src/lib/range/backtests.ts");
        for (const tf of tfs) {
          const { id, report: r } = runBacktest({ coin, tf, feePct: opt("fee") ? Number(opt("fee")) : undefined, slipPct: opt("slip") ? Number(opt("slip")) : undefined });
          const pr = (m: "J0" | "J0t" | "LUX") => {
            const w = r.warnings.all[m], s = r.trades[m].all as { n: number; edgeR?: number | null; t?: number | null };
            return `${m} 预警 ${w.issued}（同向 ${w.hit} / 反向 ${w.wrong} / 超时 ${w.timeout}，限时准确 ${w.timedAccuracy ?? "—"}%），回测 ${s.n} 笔 对随机 ${s.edgeR ?? "—"}R`;
          };
          console.log(`回测 ${coin} ${tf}：实验 ${id}，箱体 ${r.boxes.closed} 个；${pr("J0")}；${pr("J0t")}；${pr("LUX")}`);
        }
        break;
      }
      const cov = footprintCoverage(coin);
      console.log(`${coin} 逐笔足迹：${cov.n ? `${bj(cov.first)} – ${bj(cov.last)}，${cov.n} 根 5 分钟（完整 ${cov.valid}，不完整 ${cov.partial}，修订过 ${cov.revised}），${cov.rows} 行分档` : "没有"}`);
      for (const tf of tfs) {
        if (rest.includes("--advance")) {
          const r = await advanceRange(coin, tf);
          console.log(`推进 ${tf}：${r.bars} 根，${r.events.length} 个事件，${r.ms} 毫秒${r.created ? "（新建）" : ""}`);
        }
        const lin = currentLineage(coin, tf);
        if (!lin) {
          console.log(`\n${coin} ${tf}：还没有计算（打开后台开关，或加 --advance）`);
          continue;
        }
        const s = readSnapshot(lin.lineage);
        console.log(`\n${coin} ${tf}：算到 ${bj(lin.lastT + TF_SECONDS[tf])} 收盘（北京时间） · ${lin.lineage}`);
        if (s?.active) {
          const w = s.j0.data ? s.j0 : s.j0t;
          console.log(`  箱体 ${fp(s.lo)} – ${fp(s.hi)}（中轴 ${fp(s.mid)}，POC ${fp(s.poc)}），${s.zone} ${s.locationPct?.toFixed(0)}%，箱龄 ${s.age} 根，振幅 ${s.widthPct?.toFixed(2)}%`);
          console.log(`  ${s.j0.data ? "J0" : "J0t"}：${w.stage}，方向 ${w.raw ?? "缺数"}，蓄势 ${w.score?.toFixed(0) ?? "—"} 分，风险 ${w.risk}${w.frozen ? `；冻结预警 ${w.frozen > 0 ? "上破" : "下破"}（${bj(w.at)}，${w.outcome === 1 ? `剩 ${w.left} 根` : ["", "", "限时同向", "限时反向", "超时"][w.outcome]}）` : ""}`);
          console.log(`  覆盖：足迹 ${s.coverage?.toFixed(0) ?? "—"}%，tbv ${s.tbCoverage?.toFixed(0) ?? "—"}%；模型 ${Object.entries(s.models).map(([k, v]) => `${k}:${v ?? "缺"}`).join(" ")}`);
        } else if (s) console.log(`  没有箱体；参考压力 ${fp(s.ref?.res)} / 支撑 ${fp(s.ref?.sup)}${s.follow ? `；突破后跟踪 状态 ${s.follow.state}` : ""}`);
        const n = Number(opt("events") ?? 8);
        for (const e of readEvents(lin.lineage, { limit: n })) console.log(`  ${bj(e.t + TF_SECONDS[tf])} ${e.type}${e.model ? `/${e.model}` : ""}${e.dir ? (e.dir > 0 ? " ↑" : " ↓") : ""} @ ${fp(e.price)}`);
        if (rest.includes("--verify")) {
          const v = verifyRange(coin, tf);
          console.log(`  重放校验：从 ${bj(v?.from ?? null)} 起 ${v?.bars} 根，库里 ${v?.stored} 条 / 重放 ${v?.replayed} 条，差异 ${v?.mismatches.length}`);
          for (const m of v?.mismatches.slice(0, 5) ?? []) console.log(`    ${m.boxId}:${m.seq} 库里 ${m.stored ?? "无"} / 重放 ${m.replayed ?? "无"}`);
        }
      }
      console.log("\n研究信号，历史上没有证明优势，不构成开仓信号。");
      break;
    }
    case "range-job": {
      // internal: the range scheduler runs this in a child process (archive backfill / recheck, cleanup)
      const { runRangeMaintenance } = await import("../src/lib/server/rangejob.ts");
      const { logger } = await import("../src/lib/server/log.ts");
      const r = await runRangeMaintenance();
      logger.info("engine", "震荡智能维护完成", { archive: r.archive.map((x) => ({ coin: x.coin, days: x.days, revised: x.revised, mismatched: x.mismatched, missing: x.missing.length, complete: x.complete })), pruned: r.pruned });
      break;
    }
    case "research-job": {
      // internal: the weekly scheduler runs this in a child process so the site keeps serving
      const { runResearch } = await import("../src/lib/research/jobs.ts");
      const { logger } = await import("../src/lib/server/log.ts");
      const r = await runResearch();
      logger.info("engine", "研究报告已生成", r);
      break;
    }
    case "reports": {
      // read-only: the newest saved report of each kind (used by diagnose)
      const { getReport } = await import("../src/lib/research/run.ts");
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { version } = currentParams();
      const kinds = ["light", "signals", "levels", "plans", "defend", "watch", "patterns"] as const;
      for (const kind of kinds) {
        const r = getReport(undefined, kind);
        if (!r) {
          console.log(`\n${kind}：还没有生成过`);
          continue;
        }
        const count: Record<string, number> = {};
        for (const x of r.rows) count[x.verdict] = (count[x.verdict] ?? 0) + 1;
        const age = Math.round((Date.now() - r.createdAt) / 86400_000);
        console.log(`\n—— ${kind}：生成于 ${new Date(r.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC（${age} 天前），参数版本 ${r.paramsVersion}${r.paramsVersion === version ? "" : `（当前 ${version}，不一致）`}，数据源 ${r.source}，${r.rows.length} 行：${Object.entries(count).map(([k, n]) => `${k} ${n}`).join("，")}`);
        if (r.rules) console.log(`  规则：${JSON.stringify(r.rules)}`);
        printReport(r, r.id, rest.includes("--all"));
        for (const n of r.notes) console.log(`  注：${n}`);
      }
      break;
    }
    case "compare": {
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { engineParams, validateParams, DEFAULT_PARAMS } = await import("../src/lib/params.ts");
      const { compareEngines } = await import("../src/lib/research/compare.ts");
      const changes: Record<string, number | boolean> = {};
      rest.forEach((x, i) => {
        if (rest[i - 1] !== "--set") return;
        const [k, v] = x.split("=");
        changes[k] = v === "true" ? true : v === "false" ? false : Number(v);
      });
      if (!Object.keys(changes).length) throw new Error("请用 --set 参数=值 指定要对比的改动，例如 --set verdict.familyVotes=true");
      const cur = currentParams();
      const next = { ...DEFAULT_PARAMS, ...cur.values, ...changes };
      const err = validateParams(next);
      if (err) throw new Error(err);
      const r = await compareEngines(cur.engine, engineParams(next), {
        tfs: opt("tf") ? [opt("tf") as "1h"] : undefined,
        coins: opt("coin") ? [opt("coin")!.toUpperCase()] : undefined,
        step: Number(opt("step") || 1),
        onProgress: (n, total) => process.stderr.write(`\r回放 ${n}/${total}`),
      });
      process.stderr.write("\n");
      console.log(`对比 ${JSON.stringify(changes)}：${r.points} 个时点，${r.changedPct}% 的时点灯色变了，用时 ${Math.round(r.durationMs / 1000)} 秒`);
      const f = (g: { edgeR: number | null }) => (g.edgeR == null ? "    —" : `${g.edgeR >= 0 ? "+" : ""}${g.edgeR.toFixed(2)}`.padStart(5));
      console.log("  周期 灯色                     笔数  样本内 样本外   BTC   ETH  前半  后半  结论");
      for (const [label, rows] of [["改前", r.before], ["改后", r.after]] as const) {
        console.log(`${label}：`);
        for (const x of rows) {
          const c = x.cells;
          console.log(`  ${x.tf.padEnd(4)} ${x.name.padEnd(22)} ${String(c.is.n).padStart(5)} ${f(c.is)}  ${f(c.oos)} ${f(c.btc)} ${f(c.eth)} ${f(c.firstHalf)} ${f(c.secondHalf)}  ${x.verdict}`);
        }
      }
      console.log("\n优势单位 R（1R = 入场时 1 倍 ATR），已扣成本，对比同期全部时点。按工作约定，改后至少好 0.1R、BTC/ETH 和前后两半方向一致才可以上线。");
      break;
    }
    case "plan": {
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { computeTrendPlan, FRAMEWORKS } = await import("../src/lib/trendplan.ts");
      const { TF_SECONDS } = await import("../src/lib/types.ts");
      const coin = (opt("coin") ?? "BTC").toUpperCase();
      const fw = (opt("fw") ?? "4h") as "4h" | "1d";
      if (!(fw in FRAMEWORKS)) throw new Error("--fw 只能是 4h 或 1d");
      const at = opt("at");
      // a time without a zone is Beijing time, as people quote it
      const atSec = at ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(" ", "T")}+08:00`) / 1000 : null;
      if (at && !Number.isFinite(atSec)) throw new Error(`看不懂的时间：${at}，例如 --at "2026-09-23 20:00"`);
      const tf = FRAMEWORKS[fw].tf;
      const end = atSec == null ? null : Math.floor(atSec / TF_SECONDS[tf]) * TF_SECONDS[tf] + TF_SECONDS[tf];
      const p = await computeTrendPlan(coin, fw, currentParams().engine, end);
      const bj = (t: number | null) => (t == null ? "—" : new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " "));
      const fp = (x: number | null | undefined) => (x == null ? "—" : x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 100) / 100));
      console.log(`${coin} ${fw === "4h" ? "日线定方向、4 小时入场" : "周线定方向、日线入场"}：${bj(p.lastClosedT)} 那根 ${tf} K 线收盘（北京时间）`);
      console.log(`收盘价 ${fp(p.closedPrice)}，ATR ${fp(p.atr)}，数据源 ${p.source}${p.calibrated ? "" : "，缓冲用默认值"}`);
      printBig(p.big);
      if (p.brief) console.log(`\n${briefText(p.brief).join("\n")}`);
      if (p.funding) console.log(`\n${fundingLines(p.funding, (t) => bj(t).slice(11)).join("\n")}`);
      console.log(`\n${p.headline}\n${p.bias}`);
      for (const m of p.map) console.log(`  ${m.tf.padEnd(3)} ${m.view.label}：${m.view.position}`);
      if (p.week50) console.log(`  周线${weekLineText(p.week50)}，均线 ${fp(p.week50.sma)}（只描述长期趋势，不预测涨跌）`);
      for (const s of [p.long, p.short]) {
        console.log(`\n【${s.side === "long" ? "多" : "空"}】${s.headline}`);
        if (s.trigger) console.log(`  触发：${s.trigger}`);
        if (s.invalidation && s.entry != null) {
          const v = s.invalidation;
          console.log(`  入场 ${fp(s.entry)}，认错区间 ${fp(v.zone[0])}–${fp(v.zone[1])}（锚点 ${fp(v.anchor)}），止损 ${fp(v.stop)}，距离 ${v.distPct}% / ${v.distAtr} 倍 ATR${v.noise != null ? `，噪音碰到的概率 ${v.noise}%` : ""}`);
          console.log(`  沿途关键位：${s.targets.map((x) => `${fp(x.price)}（${x.label}，${x.r}R）`).join("、") || "—"}；仓位 ${s.size === "half" ? "半仓" : "正常"}`);
        }
        if (s.near) console.log(`  近止损 ${fp(s.near.stop)}，距离 ${s.near.distPct}% / ${s.near.distAtr} 倍 ATR${s.near.noise != null ? `，噪音碰到的概率 ${s.near.noise}%` : ""}，成本约 ${s.near.costR}R`);
        else if (s.nearNote) console.log(`  近止损：${s.nearNote}`);
        if (s.nearText) console.log(`  近 / 远止损：${s.nearText}`);
        for (const w of s.warnings) console.log(`  ! ${w}`);
        if (s.evidence) console.log(`  历史同类：${s.evidence.n} 笔，平均 ${s.evidence.meanR}R，对随机 ${s.evidence.edgeR}R，样本外 ${s.evidence.oosEdgeR}R，${s.evidence.verdict}`);
        const o = p.replay?.[s.side];
        const res = (x: { status: string; r: number; exit: string | null; exitT: number | null; mfe: number | null }) =>
          x.status === "open" ? `仍持有，按最后收盘 ${x.r}R` : `${bj(x.exitT)} ${x.exit === "stop" ? "移动认错位离场" : "到期离场"}，${x.r}R（最多浮盈 ${x.mfe}R）`;
        if (o) {
          console.log(o.status === "none" ? `  之后：${o.watchBars} 根 K 线内没有触发` : `  之后：${bj(o.entryT)} 以 ${fp(o.entry)} 入场、止损 ${fp(o.stop)}，${res({ status: o.status, r: o.r!, exit: o.exit, exitT: o.exitT, mfe: o.mfe })}`);
          if (o.near) console.log(`        用近止损 ${fp(o.near.stop)}：${res(o.near)}`);
        }
        const d = s.defend;
        if (d) {
          console.log(`  守位做法：${d.text}${d.size === "half" ? "（逆日线，半仓）" : ""}`);
          console.log(`    入场 ${fp(d.entry)}（${bj(d.entryT + TF_SECONDS[tf])} 收盘），远止损 ${fp(d.far.stop)}（${d.far.distAtr} 倍 ATR）${d.near ? `，近止损 ${fp(d.near.stop)}（${d.near.distAtr} 倍 ATR）` : `；${d.nearNote}`}`);
          console.log(`    ${(["flow", "oi", "turn"] as const).map((k) => `${{ flow: "主动成交", oi: "持仓量骤降", turn: "1 小时转强" }[k]} ${d.checks[k] == null ? "数据缺" : d.checks[k] ? "有" : "没有"}`).join("，")}；${d.verdictText}`);
          const od = p.replay?.defend[s.side];
          if (od) console.log(`    之后：远止损 ${res(od.far)}${od.near ? `；近止损 ${res(od.near)}` : ""}`);
        }
        const lines = p.defenses[s.side];
        if (lines.length) console.log(`  防线：${lines.map((x) => `${x.label} ${fp(x.price)}（${x.distAtr} 倍 ATR）`).join("；")}`);
      }
      if (p.scorecard) for (const r of p.scorecard.rows) console.log(`\n成绩单：${r.name}：${r.n} 笔，平均 ${r.meanR}R（随机 ${r.controlR}R），最近 12 个月 ${r.oosN} 笔平均 ${r.oosMeanR}R，${r.verdict}`);
      if (p.scorecard?.warning) console.log(`! ${p.scorecard.warning}`);
      break;
    }
    case "watch": {
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { computeWatch, fmtPrice: fp } = await import("../src/lib/watch.ts");
      const coin = (opt("coin") ?? "BTC").toUpperCase();
      const at = opt("at");
      // a time without a zone is Beijing time, as people quote it
      const atSec = at ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(" ", "T")}+08:00`) / 1000 : null;
      if (at && !Number.isFinite(atSec)) throw new Error(`看不懂的时间：${at}，例如 --at "2026-10-15 21:00"`);
      // the close of the 15-minute bar containing that moment
      const end = atSec == null ? null : Math.floor(atSec / 900) * 900 + 900;
      const v = await computeWatch(coin, currentParams().engine, end);
      const bj = (t: number | null | undefined) => (t == null ? "—" : new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " "));
      const STATE = { far: "离得远", near: "靠近", falling: "别接（还在往下打）", watching: "观察（止住了，还没转强）", turned: "已转强" } as const;
      console.log(`${coin} 盯盘：${bj(v.lastClosedT)} 那根 15 分钟 K 线收盘（北京时间）`);
      console.log(`收盘价 ${fp(v.closedPrice)}${v.forming ? `，最新价 ${fp(v.price)}` : ""}，1 小时 ATR ${fp(v.atr1h)}，扫损缓冲 ${v.buf} 倍 ATR${v.calibrated ? "" : "（默认值）"}，数据源 ${v.source}`);
      console.log(`\n${v.headline}`);
      {
        const { playbookText } = await import("../src/lib/ta/playbook.ts");
        console.log("\n接下来的两种剧本：");
        const lines = playbookText(v.playbook, v.price);
        if (v.playbook.change?.t != null) lines[lines.length - 1] = lines[lines.length - 1].replace("前后变化：", `前后变化（${bj(v.playbook.change.t + 900)} 收盘）：`);
        for (const l of lines) console.log(`  ${l}`);
      }
      printBig(v.big);
      if (v.impulse) {
        const { impulseLines } = await import("../src/lib/ta/impulse.ts");
        console.log(`\n${v.impulse.active ? "放量冲击（进行中）" : "最近一次放量冲击"}：`);
        for (const l of impulseLines(v.impulse, (t) => bj(t).slice(5))) console.log(`  ${l}`);
      }
      if (v.bigDay) {
        const { bigDayLine } = await import("../src/lib/ta/bigday.ts");
        console.log(`\n${bigDayLine(v.bigDay)}`);
      }
      if (v.flush) {
        const { flushLines } = await import("../src/lib/ta/flush.ts");
        console.log("\n扫低后的费率和持仓（只描述）：");
        for (const l of flushLines(v.flush)) console.log(`  ${l}`);
      }
      if (v.squeeze) {
        const { squeezeLines } = await import("../src/lib/ta/squeeze.ts");
        console.log(`\n${squeezeLines(v.squeeze).join("\n")}`);
      }
      if (v.phases) {
        console.log(`\n行情阶段：${v.phases.headline}`);
        for (const r of v.phases.rows) {
          const ck = ["不再创新" + (r.dir > 0 ? "低" : "高"), (r.dir > 0 ? "低" : "高") + "点站住", r.dir > 0 ? "更高的低点" : "更低的高点", r.dir > 0 ? "收盘站上反弹高点" : "收盘跌破回落低点"];
          console.log(`  ${r.tf.padEnd(3)} ${r.names.map((x, k) => (k === r.stage - 1 ? `【${x}】` : x)).join(" → ")}  ${r.checks.map((x, k) => `${x ? "✓" : "○"}${ck[k]}`).join(" ")}；作废 ${fp(r.invalid)}`);
          if (r.fact) console.log(`      ${r.fact}`);
        }
        const g = v.phases.leg;
        if (g) console.log(`  这一段从 ${fp(g.from)}（${bj(g.fromT)}）到 ${fp(g.extreme)}，收盘${g.dir > 0 ? "跌穿" : "涨过"} ${g.through.length} 个关键位${g.through.length ? `：${g.through.map((x) => `${x.name} ${fp(x.price)}`).join("、")}` : ""}`);
        const e = v.phases.early;
        if (e) console.log(`  早提示：${bj(e.t)} 细一级 15 分钟已${e.dir > 0 ? "转强" : "转弱"}，收盘 ${fp(e.price)}，止损会在 ${fp(e.stop)}`);
      }
      for (const s of [v.long, v.short]) {
        const short = s.dir < 0;
        const state = short ? STATE[s.state].replace("别接（还在往下打）", "别急着空（还在往上冲）").replace("已转强", "已转弱") : STATE[s.state];
        console.log(`\n【${short ? "空（关键高点）" : "多（关键低点）"}】${state}${s.level ? `：${s.level.name} ${fp(s.level.price)}（${s.distAtr} 倍 ATR）` : ""}${s.piercing ? "，正在刺穿" : ""}`);
        const e = s.event;
        if (!e) continue;
        console.log(`  ${bj(e.startT)} 碰到，已过 ${e.bars} 根；最新${short ? "高点" : "低点"} ${fp(e.extreme)}（${bj(e.extremeT)}）${e.bounce != null ? `，${short ? "回落低点" : "反弹高点"} ${fp(e.bounce)}` : ""}${e.reclaimed ? "，扫过后收回" : ""}；第 ${e.attempt} 次等待`);
        console.log(`  创新${short ? "高" : "低"}：${e.newExtremes.map((x) => `${bj(x.t)} ${fp(x.price)}`).join("；")}`);
        if (e.turn) console.log(`  ${bj(e.turn.t)} 15 分钟${short ? "转弱" : "转强"}：入场 ${fp(e.turn.entry)}，止损 ${fp(e.turn.stop)}（${short ? "高点" : "低点"} ${fp(e.turn.extreme)} 之外）${againstBig(v.big, s.dir) ? "；逆日线，按规则半仓" : ""}`);
        else console.log(`  还没${short ? "转弱" : "转强"}；现在的止损位会在 ${fp(e.stop)}`);
        console.log(`  1 小时${e.hourTurned ? "也已" : "还没"}${short ? "转弱" : "转强"}`);
        for (const g of s.signs ?? []) console.log(`  迹象 ${g.name}：${g.value == null ? "数据缺" : g.value ? "有" : "没有"}${g.text ? `。${g.text}` : ""}`);
      }
      const LS = { none: "", pierced: "，被刺穿·观察", broken: "，失效" } as const;
      console.log(`\n关键位（由近到远）：`);
      for (const l of [...v.levels].sort((x, y) => Math.abs(x.distAtr) - Math.abs(y.distAtr))) console.log(`  ${l.distAtr > 0 ? "上方" : "下方"} ${l.name} ${fp(l.price)}（${l.distAtr} 倍 ATR${LS[l.state]}）`);
      const m = v.move24;
      if (m) {
        console.log(`\n24 小时涨跌 ${m.changePct ?? "—"}%，比历史上 ${m.pctRank ?? "—"}% 的 24 小时波动都大${m.volRatio != null ? `；研究里大涨大跌之后 72 小时的波动是平时的 ${m.volRatio} 倍` : ""}`);
        console.log(`历史最大的日跌幅：${m.topDrops.map((x) => `${bj(x.t).slice(0, 10)} ${x.pct}%`).join("；") || "—"}`);
      }
      console.log(`\n研究：${v.research?.text ?? v.researchNote ?? "—"}`);
      break;
    }
    case "timeline": {
      const { currentParams } = await import("../src/lib/server/params-store.ts");
      const { buildTimeline, parseBj, parseStep } = await import("../src/lib/timeline.ts");
      const coin = (opt("coin") ?? "BTC").toUpperCase();
      const now = Math.floor(Date.now() / 1000);
      const from = opt("from") ? parseBj(opt("from")!) : now - 30 * 86400;
      const to = opt("to") ? parseBj(opt("to")!) : now;
      const step = parseStep(opt("step"));
      if (to - from > 400 * 86400) throw new Error("一次最多导出 400 天，请缩短 --from / --to");
      const out = opt("out");
      let lastPct = -1;
      const text = await buildTimeline({
        coin,
        from,
        to,
        step,
        ep: currentParams().engine,
        progress: (d, t) => {
          const pct = Math.floor((d / t) * 10) * 10;
          if (pct !== lastPct) (lastPct = pct), process.stderr.write(`  已完成 ${pct}%\n`);
        },
      });
      if (out) {
        fs.writeFileSync(out, text);
        console.log(`判断日志已保存：${out}（${Math.round(text.length / 1024)} KB），把这个文件发给开发者分析即可。`);
      } else process.stdout.write(text);
      break;
    }
    case "spot": {
      const { fngPoints, spotFreshness, spotSeries, syncSpotDaily } = await import("../src/lib/data/spot.ts");
      const v = await import("../src/lib/spot/valuation.ts");
      const { parseOpinionZones } = await import("../src/lib/spot/opinion.ts");
      const { getSetting } = await import("../src/lib/server/settings.ts");
      if (rest.includes("--sync")) {
        const r = await syncSpotDaily();
        console.log(`下载：Coin Metrics ${r.cmDays} 天，恐惧贪婪 ${r.fngDays} 天，最新 ${r.lastDay ?? "—"}${r.error ? `，出错：${r.error}` : ""}\n`);
      }
      const s = spotSeries("BTC");
      if (!s) throw new Error("还没有现货估值数据：先运行 spot --sync（服务在运行时后台每 6 小时自动下载）");
      const f = spotFreshness("BTC");
      const r = v.rulers(s);
      const n = v.spotNow(s, r);
      const fp = (x: number | null | undefined) => (x == null ? "—" : x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 100) / 100));
      const pc = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(x * 100)}%`);
      const sg = (x: number | null | undefined) => (x == null ? "—" : `${x > 0 ? "+" : ""}${x}%`);
      const tn = (x: number) => String(Math.round((x / 1e12) * 100) / 100);
      const cap = (x: number) => `${tn(x)} 万亿美元`;
      const zoneOf = (z: import("../src/lib/spot/valuation.ts").ZoneLabel | null) => (z ? `（${z}）` : "（历史不足 2 年，没有分位）");
      const line = (k: import("../src/lib/spot/valuation.ts").LowLineKey) => {
        const l = n.lowLines.find((x) => x.key === k)!;
        const last = l.inZone ? "现在就在低位" : l.lastDay ? `上次在低位 ${l.lastStart} 至 ${l.lastDay}（${l.daysSince} 天前）` : "从没进过低位";
        return `${l.label}：价格 ${fp(l.price)}（离现价 ${sg(l.distPct)}），${last}`;
      };
      console.log(`BTC 现货估值：${n.day} 日线收盘（UTC，Coin Metrics；共 ${f.days} 天）`);
      console.log(`价格 ${fp(n.price)}；52 周最高 ${fp(n.high52w.price)}（${n.high52w.day}），离最高 ${sg(n.high52w.distPct)}`);
      console.log(`\n200 周均线 ${fp(n.wma.wma200)}，价格是它的 ${fp(n.wma.value)} 倍，历史分位 ${pc(n.wma.pct)}${zoneOf(n.wma.zone)}`);
      console.log(`  ${line("wma")}`);
      console.log(`MVRV ${fp(n.mvrv.value)}，全网平均成本（已实现价格）${fp(n.mvrv.realizedPrice)}，历史分位 ${pc(n.mvrv.pct)}${zoneOf(n.mvrv.zone)}`);
      console.log(`  ${line("mvrv1")}`);
      console.log(`Mayer 倍数 ${fp(n.mayer.value)}，200 日均线 ${fp(n.mayer.ma200)}，历史分位 ${pc(n.mayer.pct)}${zoneOf(n.mayer.zone)}`);
      console.log(`  ${line("mayer08")}`);
      if (n.week50) console.log(`${weekLineText(n.week50)}，50 周均线 ${fp(n.week50.sma)}（只描述，跌破不是卖出信号）`);
      console.log(`总市值 ${n.marketCap ? cap(n.marketCap) : "—"}，流通 ${fp(n.supply)} 枚`);
      const g = v.fngBlock(fngPoints("BTC"));
      console.log(g ? `恐惧贪婪 ${g.value}（${g.label}，${g.day}），7 天前 ${g.ago7 ?? "—"}，30 天前 ${g.ago30 ?? "—"}，历史分位 ${pc(g.pct)}` : "恐惧贪婪：还没有数据");
      console.log(`预备金信号（跌破 200 周均线或 MVRV < 1）：${n.reserve ? "现在已触发" : "现在没有触发"}`);
      const op = parseOpinionZones(getSetting("spot.opinionZones")).value;
      console.log(`\n观点区间（${op.source}，${op.date}；是别人的观点，不是计算结果），按现在的流通量折成价格：`);
      for (const z of n.supply ? v.capZonePrices(n.supply, op.zones) : [])
        console.log(z.from === z.to ? `  ${z.label}：市值 ${cap(z.from)} → 价格 ${fp(z.priceFrom)}` : `  ${z.label}：市值 ${tn(z.from)}–${cap(z.to)} → 价格 ${fp(z.priceFrom)}–${fp(z.priceTo)}`);
      console.log(`\n历史上的几段（相隔 ${v.SPOT_RULES.episodeGapDays} 天以上算新的一段；对照 = 这一段开始前后各 2 年里每天买入；倍数按几何平均）：`);
      for (const z of v.EPISODE_ZONES) {
        const e = v.episodes(s, z.key, r);
        console.log(`\n${z.name}（${z.low ? "低位" : "高位"}，${e.from} 起可算，共 ${e.totalDays} 天，${e.rows.length} 段）`);
        for (const x of e.rows) {
          const hz = x.horizons.map((h) => (h.mult == null ? "—" : `${h.mult.toFixed(2)}x/${h.base!.toFixed(2)}x`)).join("  ");
          console.log(`  ${x.start}–${x.end}（${x.days} 天）进入价 ${fp(x.entry)}，之后 2 年内最深 ${sg(x.drawdownPct)}（${x.lowDay}），${x.recoverDays == null ? "至今没回到进入价" : `${x.recoverDays} 天回到进入价`} | 1/2/4 年 本段/同期 ${hz}`);
        }
        for (const m of e.summary) if (m.n) console.log(`  ${m.days / 365} 年：${m.n} 段里 ${m.better} 段好于同期，平均倍数比 ${m.ratio!.toFixed(2)}；${m.verdict}`);
      }
      const { bottomList, BOTTOM_RULES } = await import("../src/lib/spot/bottoms.ts");
      const b = bottomList(s, r);
      if (b) {
        console.log(`\n见底清单：6 项里亮了 ${b.litCount} 项（只描述，不是见底信号）`);
        for (const it of b.items) console.log(`  ${it.lit ? "●" : "○"} ${it.label}：${it.value}${it.price != null ? ` ${fp(it.price)}（离现价 ${sg(it.distPct)}）` : ""}`);
        console.log(`每轮第一次亮到 ${BOTTOM_RULES.half} 项（${b.from} 起可算）：`);
        for (const e of b.episodes)
          console.log(`  ${e.start} 价格 ${fp(e.price)}，亮 ${e.lit.map((k) => b.items.find((x) => x.key === k)!.label).join("、")}；之后 2 年内最深 ${sg(e.drawdownPct)}（${e.lowDay}）；1 / 2 年后 ${e.after.map((a) => (a.mult == null ? "—" : `${a.mult.toFixed(2)}x`)).join(" / ")}`);
      }
      break;
    }
    case "forward": {
      const { forwardReport, lastForwardRun, runForward } = await import("../src/lib/server/forward.ts");
      const { ruleName } = await import("../src/lib/forward/collect.ts");
      if (rest.includes("--run")) {
        const close = Math.floor(Date.now() / 1000 / 900) * 900;
        const r = await runForward(close, ["15m", "1h", "4h", "1d"]);
        console.log(`收了一轮（${new Date(close * 1000).toISOString().slice(0, 16)} UTC 收盘）：看到 ${r.seen} 条，新记 ${r.inserted} 条，用时 ${(r.ms / 1000).toFixed(1)} 秒${r.errors.length ? `，失败：${r.errors.join("；")}` : ""}`);
        console.log(`  各模块用时：${Object.entries(r.timing).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join("，")}`);
      }
      const sinceArg = opt("since");
      const since = sinceArg ? Date.parse(sinceArg.length <= 10 ? `${sinceArg}T00:00:00+08:00` : sinceArg) / 1000 : 0;
      const rep = forwardReport({ since, prefix: opt("rule") ?? undefined });
      const last = lastForwardRun();
      const bj = (t: number) => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
      console.log(`前瞻记录：${rep.settled.length} 条${last ? `；最近一轮 ${bj(last.closeSec)}（北京时间）收盘，新记 ${last.inserted} 条，用时 ${(last.ms / 1000).toFixed(1)} 秒${last.errors.length ? `，${last.errors.length} 处失败` : ""}` : "；后台还没有跑过"}`);
      console.log("只统计收盘后 30 分钟内记下的（实时）；“补记”= 服务停过或刚上线时往回补的。照做 = 有止损的按页面跟着结构移动认错位，没有止损的持有 H 根（1R = 1 倍 ATR）。");
      console.log("比随机 = 持有 H 根（ATR 计）减去同币、同周期、同方向前后 30 天每一根持有 H 根的平均。1000U = 每笔风险 1% × 仓位、复利。");
      const f = (x: number | null, d = 2) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(d)}`);
      console.log(`\n${"规则".padEnd(34)} 实时/全部  走完  胜率   照做R  固定2R  比随机(笔)    1000U   回撤`);
      for (const r of rep.rows) {
        console.log(
          `${ruleName(r.rule).padEnd(30)} ${`${r.live}/${r.n}`.padStart(9)} ${String(r.done).padStart(5)} ${r.win == null ? "    —" : `${Math.round(r.win * 100)}%`.padStart(5)} ${f(r.follow).padStart(7)} ${f(r.r2).padStart(7)} ${`${f(r.edge)}(${r.edgeN})`.padStart(11)} ${r.equity.toFixed(0).padStart(8)} ${`${Math.round(r.maxDd * 100)}%`.padStart(5)}`,
        );
      }
      const n = Number(opt("list") ?? 0);
      if (n > 0) {
        console.log(`\n最近 ${n} 条：`);
        for (const { rec, s } of [...rep.settled].sort((a, b) => b.rec.t - a.rec.t).slice(0, n)) {
          const late = rec.recordedAt / 1000 - rec.t > 1800 ? " 补记" : "";
          console.log(`  ${bj(rec.t)} ${rec.coin.padEnd(5)} ${ruleName(rec.rule)} ${rec.dir > 0 ? "多" : "空"} 入场 ${+rec.entry.toPrecision(6)}${rec.stop != null ? ` 止损 ${+rec.stop.toPrecision(6)}` : ""}${rec.size < 1 ? " 半仓" : ""} → ${s.follow == null ? "进行中" : `${f(s.follow)}R`}${late}`);
        }
      }
      break;
    }
    case "flows": {
      const { syncEtfFlows, syncPremiumHourly, samplePremium, flowsFreshness } = await import("../src/lib/data/flows.ts");
      const { buildFlowsPage } = await import("../src/lib/flows/page.ts");
      const { syncStablecoins } = await import("../src/lib/data/stablecoins.ts");
      const { stableLine, stableRankText } = await import("../src/lib/flows/stable.ts");
      const bj = (t: number) => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
      if (rest.includes("--sync")) {
        const sc = await syncStablecoins();
        console.log(`稳定币供应：${sc.days} 天，最新 ${sc.lastDay ?? "—"}${sc.error ? `，出错：${sc.error}` : ""}`);
        const e = await syncEtfFlows();
        console.log(`ETF 流入：${e.days} 天，新增 ${e.added}，修正 ${e.revised}，最新 ${e.lastDay ?? "—"}${e.error ? `，出错：${e.error}` : ""}`);
        for (;;) {
          const r = await syncPremiumHourly({ budgetMs: 60_000 });
          console.log(`溢价历史：请求 ${r.requests} 次，${r.rows} 行${r.error ? `，出错：${r.error}` : ""}`);
          if (r.complete || !r.requests) break;
          if (r.error) await new Promise((f) => setTimeout(f, 5_000));
        }
        try {
          const s = await samplePremium();
          getDb().prepare("INSERT OR REPLACE INTO premium_minute (t, cb, bn, usdt) VALUES (?, ?, ?, ?)").run(s.t, s.cb, s.bn, s.usdt);
        } catch (e) {
          console.log(`实时溢价采样失败：${(e as Error).message}`);
        }
        console.log("");
      }
      const f = flowsFreshness();
      const p = buildFlowsPage(Date.now() / 1000);
      const yi = (x: number | null) => (x == null ? "—" : `${x >= 0 ? "+" : "−"}${(Math.abs(x) / 1e8).toFixed(2)} 亿`);
      const pc = (x: number | null) => (x == null ? "—" : `${Math.round(x)}%`);
      const n = p.now;
      console.log(`ETF 流入：${f.days} 个交易日，最新 ${f.lastDay}；溢价历史 ${f.hours} 小时，最新实时采样 ${f.lastMinute ? bj(f.lastMinute) : "无"}`);
      console.log(`${n.day}（美东）净流入 ${yi(n.flow)} 美元，最近 120 个交易日分位 ${Math.round(n.pct * 100)}%；连续 ${Math.abs(n.streak)} 天${n.streak > 0 ? "流入" : "流出"}`);
      console.log(`近 3 日 ${yi(n.sum3)}（分位 ${Math.round(n.p3 * 100)}%），近 7 日 ${yi(n.sum7)}（分位 ${Math.round(n.p7 * 100)}%）→ 美国买盘：${n.state}`);
      if (p.firstFlow !== n.flow) console.log(`  首次公布 ${yi(p.firstFlow)}，之后修正为 ${yi(n.flow)}`);
      console.log(`分基金：${p.funds.slice(0, 6).map((x) => `${x.name} ${yi(x.flow)}`).join("，") || "—"}`);
      console.log(p.turn ? `流向转变：${p.turn.title}` : "流向转变：最新一天不是（按默认门槛）");
      if (p.stable) console.log(`稳定币（${p.stable.day}）：${stableLine(p.stable)}${stableRankText(p.stable.rank) ? `30 天变化${stableRankText(p.stable.rank)}。` : ""}\n  ${p.stable.fact}`);
      else console.log("稳定币：还没下载到（或已过期），可以运行 signallight flows --sync");
      const r = p.radar;
      const zs = (z: number | null | undefined) => (z == null ? "—" : `${z >= 0 ? "+" : ""}${z.toFixed(2)}`);
      console.log(`\n盘前雷达（${r.day}，${r.phase}${r.weekend ? "，周末" : ""}）：Z ${zs(r.z)}${r.band ? `（${r.band}）` : ""}，溢价 ${r.prem == null ? "—" : `${(r.prem * 100).toFixed(4)}%`}；当天 ETF 净流入的历史比例 ${pc(r.inflowPct)}（所有日子 ${pc(r.baseInflowPct)}）`);
      if (r.prevDay) console.log(`上一个交易日 ${r.prevDay.day}：Z ${zs(r.prevDay.z)}`);
      if (r.live) console.log(`实时：真实溢价 ${(r.live.prem * 100).toFixed(4)}%（名义 ${(r.live.nominal * 100).toFixed(4)}%，USDT ${r.live.usdt}），${bj(r.live.t)}`);
      console.log(`\nZ 分档（${r.tableDays} 个交易日）：档位 | 天数 | 当天 ETF 净流入 | 美股时段 BTC 上涨 | 平均`);
      for (const x of r.table) console.log(`  ${x.label.padEnd(10)} ${String(x.days).padStart(4)} | ${pc(x.inflowPct).padStart(4)} | ${pc(x.upPct).padStart(4)} | ${x.avgPct == null ? "—" : x.avgPct.toFixed(2) + "%"}`);
      const fl = p.follows;
      console.log(`\n流入和涨跌的相关系数（${fl.days} 天）：当天 ${fl.sameDay.toFixed(2)}，之前 5 天 ${fl.prev5.toFixed(2)}，之后 1 天 ${fl.next1.toFixed(2)}，之后 7 天 ${fl.next7.toFixed(2)}`);
      console.log(`像 ${n.day} 这样（${p.similar.label}）之后：${p.similar.rows.map((x) => `${x.days} 天 ${x.avgPct.toFixed(2)}%/涨 ${Math.round(x.upPct)}%`).join("，")}；所有日子：${p.similar.all.map((x) => `${x.days} 天 ${x.avgPct.toFixed(2)}%/涨 ${Math.round(x.upPct)}%`).join("，")}`);
      console.log(`\n${p.facts.flowNoEdge}\n${p.facts.zFlow}\n${p.facts.zPrice}`);
      break;
    }
    case "liq": {
      const { syncOiLive, fillOiFromArchive, oiCoverage, LIQ_COINS } = await import("../src/lib/data/liq.ts");
      const { computeLiq, barsNeeded, isLiqWindow, DEFAULT_WINDOW, LIQ_WINDOWS } = await import("../src/lib/liq/page.ts");
      const window = opt("window") ?? DEFAULT_WINDOW;
      if (!isLiqWindow(window)) {
        console.log("统计窗口只有 24h、7d、30d");
        process.exitCode = 1;
        break;
      }
      const { readStored, PRIMARY_SOURCE, getKlines } = await import("../src/lib/data/klines.ts");
      const { priceText, usdText } = await import("../src/lib/liq/view.ts");
      const bj = (t: number) => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
      const coinArg = opt("coin")?.toUpperCase();
      const coins = coinArg ? LIQ_COINS.filter((c) => c === coinArg) : [...LIQ_COINS];
      if (!coins.length) {
        console.log("清算地图只有 BTC 和 ETH");
        process.exitCode = 1;
        break;
      }
      const at = opt("at");
      // 不带时区的时间按北京时间；算到包含这一刻的 5 分钟 K 线收盘
      const atSec = at ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(" ", "T")}+08:00`) / 1000 : null;
      if (at && !Number.isFinite(atSec)) throw new Error(`看不懂的时间：${at}，例如 --at "2026-12-18 23:55"`);
      const nowMs = atSec == null ? Date.now() : (Math.floor(atSec / 300) * 300 + 300) * 1000;
      if (rest.includes("--sync")) {
        for (const c of coins) {
          const r = await syncOiLive(c);
          console.log(`${c} 持仓量（交易所）：请求 ${r.requests} 次，${r.rows} 行${r.error ? `，出错：${r.error}` : ""}`);
          // 交易所只给 30 天，更早的和缺的用公开归档补
          const a = await fillOiFromArchive(c);
          console.log(`${c} 持仓量（公开归档）：请求 ${a.requests} 次，${a.rows} 行${a.error ? `，出错：${a.error}` : ""}`);
          await getKlines(c, "5m").catch((e) => console.log(`${c} 5 分钟 K 线：${(e as Error).message}`));
        }
        console.log("");
      }
      for (const c of coins) {
        const cov = oiCoverage(c);
        const all = readStored(c, "5m", PRIMARY_SOURCE, 40 * 288);
        const bars = all.filter((b) => b.t + 300 <= nowMs / 1000).slice(-barsNeeded(window));
        const p = computeLiq(c, bars, nowMs, window);
        console.log(`== ${c} 清算地图 · 统计 ${LIQ_WINDOWS[window].label}（按 ${bj(p.asOf)} 收盘，现价 ${priceText(p.price)}，用时 ${p.ms} ms）`);
        console.log(`持仓量：${cov.n} 行，${cov.first ? bj(cov.first) : "—"} 到 ${cov.last ? bj(cov.last) : "—"}；这次算进 ${p.coverage.withOi}/${p.coverage.bars} 根（${p.oiDays} 天）${p.ready ? "" : "（不到 1 天，页面会提示数据在积累）"}`);
        console.log(p.headline);
        for (const l of p.lines) console.log(`  ${l}`);
        for (const side of ["short", "long"] as const) {
          console.log(side === "short" ? "上方空头清算区：" : "下方多头清算区：");
          for (const z of [...p.zones[side]].sort((a, b) => b.lo - a.lo)) console.log(`  ${priceText(z.lo)}–${priceText(z.hi)}  ${usdText(z.usd).padStart(9)}  ${z.distPct >= 0 ? "+" : ""}${z.distPct.toFixed(2)}%  ${z.strength}（${z.x.toFixed(1)} 倍）`);
        }
        for (const ch of p.changes)
          console.log(`${ch.hours} 小时变化：空头 ${usdText(ch.short.change)}（新增 ${usdText(ch.short.added)}，扫掉 ${usdText(ch.short.swept)}，平仓 ${usdText(ch.short.closed)}，过期 ${usdText(ch.short.expired)}）；多头 ${usdText(ch.long.change)}（新增 ${usdText(ch.long.added)}，扫掉 ${usdText(ch.long.swept)}，平仓 ${usdText(ch.long.closed)}，过期 ${usdText(ch.long.expired)}）`);
        const w = p.real.windows;
        console.log(p.real.since ? `真实爆仓（从 ${bj(p.real.since / 1000)} 起采集）：${w.map((x) => `${x.hours} 小时 多 ${usdText(x.long)} / 空 ${usdText(x.short)}`).join("，")}` : "真实爆仓：还没有采集记录（网站进程启动后自动采集）");
        if (p.calib) console.log(`估算对真实（${p.calib.hours} 小时）：估算 ${usdText(p.calib.est)}，真实 ${usdText(p.calib.real)}，相关 ${p.calib.corr == null ? "—" : p.calib.corr.toFixed(2)}`);
        console.log("");
      }
      const { LIQ_RULES } = await import("../src/lib/liq/engine.ts");
      console.log(`口径：Binance 永续 5 分钟持仓量变化估算，杠杆分布 ${LIQ_RULES.tiers.map((x) => `${x.lev} 倍 ${Math.round(x.w * 100)}%`).join("、")}，维持保证金率 ${LIQ_RULES.mmr * 100}%，只算统计窗口里新开的仓位（24 小时 / 7 天 / 30 天，默认 7 天，--window 24h|7d|30d）。是估算，不是挂单。`);
      break;
    }
    case "pmi": {
      const { RULES } = await import("../src/lib/pmi/rules.ts");
      const { refreshDataHealth } = await import("../src/lib/pmi/adapters.ts");
      const { stateFreshness, computeAndStoreStates } = await import("../src/lib/pmi/states.ts");
      const { importReport } = await import("../src/lib/pmi/report.ts");
      const bj = (t: number | null | undefined) => (t == null ? "—" : new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " "));
      if (rest.includes("--sync")) {
        const { syncLive } = await import("../src/lib/pmi/sync.ts");
        const r = await syncLive();
        if ("busy" in r) console.log("另一个同步正在运行，本次跳过");
        else
          for (const x of r.results)
            console.log(`  ${x.endpoint}：${x.status}${x.rows != null ? ` ${x.rows} 行` : ""}${x.rejected ? `，丢弃 ${x.rejected} 行` : ""}${x.error ? `，出错：${x.error}` : ""}`);
      }
      if (rest.includes("--backfill")) {
        const { backfillBatch } = await import("../src/lib/pmi/backfill.ts");
        for (;;) {
          const r = await backfillBatch(Math.floor(Date.now() / 1000), 60_000);
          console.log(`归档回补：${r.files} 个文件，${r.rows} 行`);
          if (!r.files) break;
        }
      }
      const fundingFrom = opt("funding-from");
      if (fundingFrom) {
        // REST range backfill of settled funding; the rows are labelled as received now
        const { backfillFunding } = await import("../src/lib/pmi/sync.ts");
        const from = Date.parse(fundingFrom + "T00:00:00Z") / 1000;
        const to = opt("funding-to") ? Date.parse(opt("funding-to")! + "T00:00:00Z") / 1000 : Math.floor(Date.now() / 1000);
        const r = await backfillFunding(from - 8 * 3600, to);
        console.log(`资金费补齐：取到 ${r.fetched} 条，写入或更新 ${r.stored} 条，丢弃 ${r.rejected} 条`);
      }
      const fundingFile = opt("import-funding");
      if (fundingFile) {
        // a REST response saved elsewhere (this machine cannot reach fapi): same labels as --funding-from
        const { fundingFromRest } = await import("../src/lib/pmi/sync.ts");
        const { storeFunding } = await import("../src/lib/pmi/store.ts");
        const fs = await import("node:fs");
        const { out, rejected } = fundingFromRest(
          JSON.parse(fs.readFileSync(fundingFile, "utf8")),
          Math.floor(fs.statSync(fundingFile).mtimeMs / 1000),
          `rest:fundingRate file ${fundingFile.split("/").at(-1)}`,
        );
        console.log(`资金费导入：${out.length} 条，写入或更新 ${storeFunding(out)} 条，丢弃 ${rejected} 条`);
      }
      if (rest.includes("--states")) {
        const r = computeAndStoreStates();
        console.log(`状态计算：到 ${bj(r.point)}，共 ${r.frames} 个时点，写入 ${r.written} 行（保留 ${r.stored} 行）`);
      }
      const file = opt("import-report");
      if (file) {
        const r = importReport(file);
        console.log(`研究报告已导入：${r.id}，${r.rows} 行，结论「${r.verdict}」${r.dataVersion ? `，数据版本 ${r.dataVersion}` : ""}${r.coverageEnd ? `，覆盖到 ${r.coverageEnd}` : ""}`);
        const { STUDY_V2 } = await import("../src/lib/pmi/page.ts");
        if (r.id !== RULES.researchVersion && r.id !== STUDY_V2)
          console.log(`! 页面读取的报告版本是 ${RULES.researchVersion}（研究表）和 ${STUDY_V2}（六问卡的通过数），导入的版本都不是，页面不会显示它`);
      }
      const h = refreshDataHealth();
      console.log(`\nPMI（合约博弈）BTCUSDT：规则 ${RULES.version}，研究 ${RULES.researchVersion}`);
      console.log(`采集：实时${process.env.PMI_ENABLED === "1" ? "已开启" : "未开启（PMI_ENABLED≠1）"}，归档回补${process.env.PMI_ARCHIVE_ENABLED === "1" ? "已开启" : "未开启"}`);
      console.log("指标                 来源      条数       最早              最新");
      for (const m of h.metrics)
        console.log(`  ${m.metric.padEnd(20)} ${(m.origin === "archive" ? "归档" : "实时").padEnd(8)} ${String(m.n).padStart(9)}  ${bj(m.first)}  ${bj(m.last)}`);
      for (const b of h.bars)
        console.log(`  ${(b.source === "binance-spot" ? "现货小时K线" : "永续小时K线").padEnd(20)} ${"—".padEnd(8)} ${String(b.n).padStart(9)}  ${bj(b.first)}  ${bj(b.last)}`);
      console.log(`  ${"已结算资金费率".padEnd(20)} ${"—".padEnd(8)} ${String(h.funding.n).padStart(9)}  ${bj(h.funding.first)}  ${bj(h.funding.last)}`);
      const f = stateFreshness();
      console.log(`\n每小时状态：${f.rows} 行，保留 ${f.keepDays} 天（引擎窗口 ${f.engineDays} 天）；最新时点 ${bj(f.latestAsOf)}，落后 ${f.behindHours ?? "—"} 小时`);
      console.log(`最近一次计算 ${bj(f.jobAt)}${f.ageSec == null ? "" : `（${Math.round(f.ageSec / 60)} 分钟前）`}`);
      if (h.failures.length) {
        console.log("\n失败的同步项：");
        for (const x of h.failures) console.log(`  ${x.key}：${x.status}，${bj(x.updated_at)}，${x.detail}`);
      }
      console.log(`修订记录 ${h.revisions} 条`);
      break;
    }
    case "pmi-job": {
      const { computeAndStoreStates } = await import("../src/lib/pmi/states.ts");
      const { recordLatestEvent } = await import("../src/lib/pmi/events.ts");
      const { refreshDataHealth } = await import("../src/lib/pmi/adapters.ts");
      const r = computeAndStoreStates();
      // the page only reads this stored summary; scanning it in a request blocked the whole site
      refreshDataHealth();
      // right after the live decision, in the same process: the 15-minute sync used to race the job here
      recordLatestEvent(r.point);
      console.log(`PMI 状态计算完成：${r.frames} 个时点，写入 ${r.written} 行，保留 ${r.stored} 行，${r.live ? "已记入实时决策" : `未记入实时决策（晚了 ${r.lagSec} 秒或已有记录）`}`);
      break;
    }
    case "pmi-replay": {
      const { computeAndStoreReplay } = await import("../src/lib/pmi/states.ts");
      const at = Number(rest[0]);
      if (!Number.isSafeInteger(at)) throw new Error("用法：cli.ts pmi-replay <Unix 秒>");
      console.log(computeAndStoreReplay(at) ? "PMI 历史回放已保存" : "PMI 历史回放：该时点没有可算的数据");
      break;
    }
    default:
      console.log("用法：cli.ts migrate | admin [--user 名称] [--password 密码] | backup | restore 文件 | info | history [--sync] | research [--kind …] | compare --set … | plan [--coin BTC] [--at 时间] | watch [--coin BTC] [--at 时间] | spot [--sync] | flows [--sync] | pmi [--sync] [--backfill] [--states] [--import-report 文件]");
      process.exitCode = cmd ? 1 : 0;
  }
}

main().catch((e) => {
  console.error(`错误：${(e as Error).message}`);
  process.exit(1);
});
