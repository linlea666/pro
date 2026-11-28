/**
 * E50（2026-11-28）：震荡智能 V4.0 的研究和回测（PRD §9），用和页面同一个引擎。
 *
 *   node --experimental-strip-types scripts/research-data/e50.ts <dataDir> <outDir> [--coins BTC,ETH] [--tfs 1h,4h,1d]
 *
 * <dataDir> 用 build.ts 建的研究库（BTC 的足迹先用 `cli.ts range --sync-trades` 下归档）。每个 币 × 周期 写
 * <outDir>/<coin>-<tf>.json（完整报告，含实验 ID）、-trades.csv（逐笔）、-warnings.csv（逐个预警）、-boxes.csv（逐个箱体），
 * 并打印摘要。不要在这个库上起网站服务（每日清理会删 K 线）。
 */
import fs from "node:fs";
import path from "node:path";

const [dir, out] = process.argv.slice(2);
if (!dir || !out) {
  console.log("usage: e50.ts <dataDir> <outDir> [--coins BTC,ETH] [--tfs 1h,4h,1d]");
  process.exit(1);
}
process.env.DATA_DIR = dir;
process.env.LOG_LEVEL = "error";
const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const { runBacktest, readBacktest, readBacktestTrades } = await import("../../src/lib/range/backtests.ts");
type Timeframe = import("../../src/lib/types.ts").Timeframe;
fs.mkdirSync(out, { recursive: true });

const csv = (rows: Record<string, unknown>[]) => {
  if (!rows.length) return "";
  const keys = Object.keys(rows[0]);
  const cell = (v: unknown) => {
    const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [keys.join(","), ...rows.map((r) => keys.map((k) => cell(r[k])).join(","))].join("\n");
};
const day = (t: number | null) => (t == null ? "—" : new Date(t * 1000).toISOString().slice(0, 10));

for (const coin of arg("--coins", "BTC,ETH").split(","))
  for (const tf of arg("--tfs", "1h,4h,1d").split(",") as Timeframe[]) {
    const t0 = Date.now();
    const { id, report: r } = runBacktest({ coin, tf });
    const full = readBacktest(id)!;
    const base = path.join(out, `${coin}-${tf}`);
    fs.writeFileSync(`${base}.json`, JSON.stringify(full.report, null, 1));
    fs.writeFileSync(`${base}-trades.csv`, csv(readBacktestTrades(id, 0, 100000)));
    fs.writeFileSync(`${base}-warnings.csv`, csv(full.report.warnList));
    fs.writeFileSync(`${base}-boxes.csv`, csv(full.report.boxList.map((b: Record<string, unknown>) => ({ ...b, initial: JSON.stringify(b.initial), fixed: JSON.stringify(b.fixed), prior: JSON.stringify(b.prior) }))));
    console.log(`\n=== ${coin} ${tf}  实验 ${id}  ${day(r.from)} – ${day(r.to)}  ${r.bars} 根  验证段起 ${day(r.cuts.valid)} 测试段起 ${day(r.cuts.test)}  ${Date.now() - t0} ms`);
    console.log(`箱体 ${r.boxes.all}（结束 ${r.boxes.closed}：上 ${r.boxes.up} / 下 ${r.boxes.down}，删失 ${r.boxes.censored}）；多数方向基准（训练段定 ${r.majority.dir === 1 ? "上" : "下"}，上破占 ${r.majority.trainUpShare}%）测试段 ${r.majority.hit.test}%`);
    for (const [name, k] of [["成箱时", "initial"], ["成箱后第3根", "fixed"], ["破前一根(诊断)", "prior"]] as const) {
      const row = (m: string) => {
        const a = r.direction.all[m][k], te = r.direction.test[m][k];
        return `${m} ${a.rate ?? "—"}%(${a.correct}/${a.predicted},覆盖${a.coverage ?? "—"}%,缺${a.missing}) 测${te.rate ?? "—"}%(${te.predicted})`;
      };
      console.log(`  ${name}：${["A", "B", "C", "D", "M2t", "M2", "M8"].map(row).join("；")}`);
    }
    for (const m of ["J0", "J0t", "LUX"]) {
      const w = r.warnings.all[m], te = r.warnings.test[m];
      const tr = r.trades[m];
      console.log(
        `  ${m} 预警 ${w.issued}：同向 ${w.hit} 反向 ${w.wrong} 超时 ${w.timeout} 删失 ${w.censored}；限时准确 ${w.timedAccuracy ?? "—"}% ${JSON.stringify(w.timedCi)}，方向条件 ${w.conditional ?? "—"}%，覆盖 ${w.coverage ?? "—"}%，提前 ${w.leadMedian ?? "—"} 根${w.exploratory ? "（样本不足，探索性）" : ""}；测试段 ${te.issued} 个、限时 ${te.timedAccuracy ?? "—"}%`,
      );
      const s = tr.all;
      if (s.n) console.log(`     回测 ${s.n} 笔：胜率 ${s.winRate}%，平均 ${s.meanPct}%，累计 ${s.totalPct}%，回撤 ${s.maxDrawdownPct}%，PF ${s.profitFactor}，${s.meanR}R 对随机 ${s.controlR}R = ${s.edgeR}R（t ${s.t}，月块 bootstrap ${JSON.stringify(s.bootCi)}）；前半 ${tr.firstHalf.edgeR ?? "—"}R 后半 ${tr.secondHalf.edgeR ?? "—"}R 测试段 ${tr.test.edgeR ?? "—"}R（${tr.test.n} 笔）；缺资金费 ${s.fundingMissing} 笔`);
    }
    for (const m of ["A", "B", "C", "D", "M2t"]) {
      const s = r.modelTrades[m].all, mt = r.modelTrades[m];
      if (s.n) console.log(`  成箱交易 ${m}：${s.n} 笔，胜率 ${s.winRate}%，${s.meanR}R 对随机 ${s.controlR}R = ${s.edgeR}R（t ${s.t}）；前半 ${mt.firstHalf.edgeR ?? "—"}R 后半 ${mt.secondHalf.edgeR ?? "—"}R 测试段 ${mt.test.edgeR ?? "—"}R（${mt.test.n} 笔）`);
    }
    console.log(`  LuxAlgo 原版：最终云颜色 ${r.lux.finalColour}%（事后复现，不是预测），破前一根 ${r.lux.prior}%（诊断），${r.lux.boxes} 个箱体`);
  }
