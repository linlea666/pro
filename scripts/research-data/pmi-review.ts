/** Post-run acceptance audit. Cannot upgrade retrospective results to forward evidence. */
import fs from "node:fs";
import { getDb } from "../../src/lib/server/db.ts";
interface Cell {
  n: number;
  netN: number;
  mean: number | null;
}
interface Control {
  n: number;
  edge: number | null;
  ci95: number[] | null;
  clusterCi95: number[] | null;
  p: number | null;
}
interface Row {
  family: string;
  id: string;
  split: string;
  horizon: number;
  primary: boolean;
  stats: Cell;
  q: number | null;
  qPrimary: number | null;
  controls: Record<string, Control>;
  verdict: string;
  gates?: Record<string, boolean>;
}
interface Sensitivity {
  delay: number;
  windowDays: number;
  results: { id: string; stats: Cell }[];
}
const file = "docs/pmi/results/research.json";
const report = JSON.parse(fs.readFileSync(file, "utf8")) as {
  version: string;
  rows: Row[];
  sensitivities: Sensitivity[];
  verdict: string;
  acceptance?: unknown;
  dataVersion?: string;
  coverageVersion?: string;
  dataVersionMismatch?: boolean;
  coverageEnd?: string;
  baseRates?: Record<string, Record<string, { hours: number; share: number; runs: number; independentEvents24h: number; medianRunHours: number | null }>>;
};
const audit = JSON.parse(
  fs.readFileSync("docs/pmi/results/data-audit.json", "utf8"),
) as { dataVersion: string };

// A report computed on another data snapshot keeps its own version and is marked. It is never silently
// relabelled, and a mismatch can never be promoted.
const mismatch = report.dataVersion !== audit.dataVersion;
if (mismatch) {
  report.coverageVersion = report.dataVersion;
  report.dataVersionMismatch = true;
}

for (const row of report.rows) {
  if (row.split !== "retrospective") continue;
  const group = report.rows.filter(
      (r) => r.id === row.id && r.horizon === row.horizon,
    ),
    matched = row.controls.matched;
  const sensitivities = report.sensitivities
    .filter((s) => s.delay !== 3600)
    .map((s) => s.results.find((r) => r.id === row.id)?.stats);
  // the more conservative of the event-level and the month-clustered interval
  const lower = matched.clusterCi95 ?? matched.ci95;
  row.gates = {
    total100: group.reduce((n, r) => n + r.stats.netN, 0) >= 100,
    holdout30: row.stats.netN >= 30,
    matched30: matched.n >= 30,
    fdr: row.q != null && row.q < 0.05,
    // the primary family is corrected on its own; passing the wide family alone is not enough
    fdrPrimary: !row.primary || (row.qPrimary != null && row.qPrimary < 0.05),
    positiveEdge: matched.edge != null && matched.edge > 0,
    positiveLowerCI: lower != null && lower[0] > 0,
    adjacentPeriods: group
      .filter((r) => r.split !== "retrospective")
      .every(
        (r) => r.controls.matched.edge != null && r.controls.matched.edge > 0,
      ),
    sensitivity24h:
      row.horizon === 24 &&
      sensitivities.every(
        (s) => s && s.netN >= 30 && s.mean != null && s.mean > 0,
      ),
    dataVersionMatch: !mismatch,
    forwardValidated: false,
  };
  row.verdict =
    row.stats.netN < 30
      ? "样本不足"
      : Object.entries(row.gates)
            .filter(([key]) => key !== "forwardValidated")
            .every(([, v]) => v)
        ? "回顾性门槛通过，仍待前瞻验证"
        : "无可证明优势（未通过全部预注册门槛）";
}
report.acceptance = {
  checks:
    "100总体 / 30 holdout / q<.05（全部族与主假设族）/ 对照差为正且更保守区间下界>0 / 相邻子期 / 稳健性 / 数据版本一致 / 前瞻",
  retrospectivePassed: report.rows.filter((r) =>
    r.verdict.startsWith("回顾性门槛通过"),
  ).length,
  forwardPassed: 0,
  dataVersionMismatch: mismatch,
  delay60: "所有账户过期；可交易性未知，不因缺数据放宽有效期",
  costs:
    "每个row.costSensitivity保留低/默认/高往返成本，尚未使用真实成交与结算标记价账单",
};
const text = JSON.stringify(report, null, 2);
fs.writeFileSync(file, text);
getDb()
  .prepare("UPDATE pmi_reports SET data=? WHERE id=?")
  .run(text, report.version);

const pct = (x: number | null) =>
  x == null ? "未知" : `${(x * 100).toFixed(3)}%`;
const table = report.rows
  .filter((r) => r.split === "retrospective")
  .map(
    (r) =>
      `|${r.primary ? "**主** " : ""}${r.family}|${r.id}|${r.horizon}|${r.stats.n}/${r.stats.netN}|${pct(r.stats.mean)}|${pct(r.controls.matched.edge)}|${r.q ?? "未知"}|${r.primary ? (r.qPrimary ?? "未知") : "—"}|${r.verdict}|`,
  )
  .join("\n");
const rates = report.baseRates?.last12Months ?? {};
const rateRows = Object.entries(rates)
  .filter(([, v]) => v.hours > 0)
  .sort((a, b) => b[1].hours - a[1].hours)
  .map(
    ([id, v]) =>
      `|${id}|${v.hours}|${(v.share * 100).toFixed(2)}%|${v.runs}|${v.independentEvents24h}|${v.medianRunHours ?? "—"}|`,
  )
  .join("\n");
const markdown = fs
  .readFileSync("docs/PMI_RESEARCH.md", "utf8")
  .split("\n\n## 结果表（最终回顾期）")[0]
  .split("\n\n## 逐项晋级验收")[0];
fs.writeFileSync(
  "docs/PMI_RESEARCH.md",
  markdown +
    `\n\n## 结果表（最终回顾期）\n\n|族|规则|期限h|事件N/净收益N|均值|匹配对照差|q(全部族)|q(主假设族)|结论|\n|---|---|---:|---:|---:|---:|---:|---:|---|\n${table}\n\n「结论」列与 gates 用同一措辞；粗体「主」是 10 个预注册主假设。\n` +
    `\n\n## 基准发生率（最近 12 个月）\n\n当前状态有多常见，本身不是信号。\n\n|状态|小时数|占比|连续段数|24h 独立事件数|中位持续小时|\n|---|---:|---:|---:|---:|---:|\n${rateRows}\n` +
    `\n\n## 逐项晋级验收\n\n${JSON.stringify(report.acceptance)}\n\n每个最终回顾性结果的 gates 对象记录全部门槛；不满足即不晋级。\n`,
);
console.log(JSON.stringify(report.acceptance));
