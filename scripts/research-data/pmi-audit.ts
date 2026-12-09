import fs from "node:fs";
import { createHash } from "node:crypto";
import { getDb } from "../../src/lib/server/db.ts";
import { refreshDataHealth } from "../../src/lib/pmi/adapters.ts";
import { unzipSingle } from "../../src/lib/data/archive.ts";
import {
  classifyRow,
  summarizeDrift,
  TAKER_CAP,
  PRICE_CAP,
  MARGIN,
  MIN_DAY_ROWS,
  SHIFTED_DAY_SHARE,
  NORMAL_DAY_SHARE,
  type DriftInput,
} from "./pmi-drift.ts";
const d = getDb();
const date = (s: number | null) =>
  s == null ? null : new Date(s * 1000).toISOString();
const gapList = (times: number[], step: number) => {
  const out: { from: number; to: number; missing: number }[] = [];
  for (let i = 1; i < times.length; i++)
    if (times[i] - times[i - 1] > step)
      out.push({
        from: times[i - 1] + step,
        to: times[i] - step,
        missing: Math.floor((times[i] - times[i - 1]) / step) - 1,
      });
  return out;
};
const coverage = [];
for (const metric of [
  "allRatio",
  "topAccountRatio",
  "topPositionRatio",
  "oi",
  "oiUsd",
  "takerRatio",
]) {
  const rows = d
    .prepare(
      "SELECT observed_at t FROM pmi_metrics WHERE metric=? AND origin='archive' ORDER BY observed_at",
    )
    .all(metric) as { t: number }[];
  const times = rows.map((r) => r.t),
    gaps = gapList(times, 900),
    first = times[0] ?? null,
    last = times.at(-1) ?? null,
    expected = first != null && last != null ? (last - first) / 900 + 1 : 0;
  coverage.push({
    metric,
    first: date(first),
    last: date(last),
    n: times.length,
    expected,
    coverage: expected ? times.length / expected : 0,
    gaps,
  });
}
for (const source of ["binance-futures", "binance-spot"]) {
  const rows = d
    .prepare("SELECT t FROM pmi_bars WHERE source=? ORDER BY t")
    .all(source) as { t: number }[];
  const times = rows.map((r) => r.t);
  coverage.push({
    metric: source + "-1h",
    first: date(times[0] ?? null),
    last: date(times.at(-1) ?? null),
    n: times.length,
    expected: times.length ? (times.at(-1)! - times[0]) / 3600 + 1 : 0,
    coverage: times.length
      ? times.length / ((times.at(-1)! - times[0]) / 3600 + 1)
      : 0,
    gaps: gapList(times, 3600),
  });
}
const manifest = JSON.parse(
  fs.readFileSync("data/pmi-archives/manifest-all.json", "utf8"),
);
const failures = manifest.results.filter(
  (r: { status: string }) => r.status !== "ok",
);
const inputHash = createHash("sha256");
for (const sql of [
  "SELECT source,symbol,metric,period_sec,observed_at,available_at,value,long_share,short_share,origin,quality,availability,raw_ref FROM pmi_metrics ORDER BY source,symbol,metric,period_sec,observed_at,origin",
  "SELECT * FROM pmi_bars ORDER BY source,symbol,period_sec,t",
  "SELECT * FROM pmi_funding ORDER BY t",
]) {
  for (const row of d.prepare(sql).iterate())
    inputHash.update(JSON.stringify(row) + "\n");
}

// ── R10 交叉核对（不进入引擎、不改任何状态）───────────────────────────────
// A. 精确核对：1 小时 K 线的主动买入量是否等于同小时 12 根 5 分钟 K 线的主动买入量之和。
// B. 标签漂移：归档 metrics 的 create_time 标签是否稳定。用 takerRatio（主）与「隐含标记价 = oiUsd ÷ oi」（辅）
//    对 5 分钟 K 线逐行判别该行实际对应的快照时点（候选偏移 −900…+900 秒），判定逻辑在 pmi-drift.ts。
// C. 影响与决定：见 crossCheck.decision。
const dir5 = "data/pmi-r10-5m";
const sec5 = (n: number) =>
  Math.floor(n / (n > 1e14 ? 1e6 : n > 1e11 ? 1000 : 1));
const k5 = new Map<number, { c: number; v: number; tbv: number }>();
const fiveDays = new Set<string>();
let fiveFiles = 0;
for (const name of fs
  .readdirSync(dir5)
  .filter((x) => x.endsWith(".zip"))
  .sort()) {
  const day = name.match(/(\d{4}-\d{2}-\d{2})\.zip$/)?.[1];
  if (!day) continue;
  fiveFiles++;
  fiveDays.add(day);
  const csv = unzipSingle(fs.readFileSync(`${dir5}/${name}`));
  for (const line of csv.trim().split(/\r?\n/)) {
    const f = line.split(",");
    if (f[0] === "open_time") continue;
    const n = f.map((x) => (x.trim() === "" ? NaN : Number(x)));
    if (!Number.isFinite(n[0]) || ![n[4], n[5], n[9]].every(Number.isFinite))
      continue;
    k5.set(sec5(n[0]), { c: n[4], v: n[5], tbv: n[9] });
  }
}
// 抽样里按连续日期补下的段（早前核对时留下的），其余是每 3 天取 1 天。
const contiguous: { from: string; to: string; days: number }[] = [];
for (const day of [...fiveDays].sort()) {
  const last = contiguous.at(-1);
  if (
    last &&
    Date.parse(day + "T00:00:00Z") - Date.parse(last.to + "T00:00:00Z") ===
      86400000
  ) {
    last.to = day;
    last.days++;
  } else contiguous.push({ from: day, to: day, days: 1 });
}
const longBlocks = contiguous.filter((b) => b.days >= 5);
const metricFiles = new Map<string, string>();
for (const name of fs
  .readdirSync("data/pmi-archives")
  .filter((x) => x.endsWith(".zip") && x.includes("metrics"))) {
  const day = name.match(/(\d{4}-\d{2}-\d{2})\.zip$/)?.[1];
  if (day && fiveDays.has(day)) metricFiles.set(day, name);
}
const driftItems: DriftInput[] = [];
const validPerDay = new Map<string, number>();
const emptyRatioDays: string[] = [];
for (const [day, name] of metricFiles) {
  const seenInFile = new Set<number>();
  const csv = unzipSingle(fs.readFileSync(`data/pmi-archives/${name}`));
  const lines = csv.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const head = lines.shift()!.split(",").map((s) => s.trim());
  const ix = (k: string) => head.indexOf(k);
  const ti = ix("create_time"),
    oiI = ix("sum_open_interest"),
    ouI = ix("sum_open_interest_value"),
    trI = ix("sum_taker_long_short_vol_ratio");
  if (ti < 0 || oiI < 0 || ouI < 0 || trI < 0) continue;
  let validInDay = 0,
    ratioEmpty = 0;
  for (const line of lines) {
    const c = line.split(",");
    const t = Date.parse(c[ti].replace(" ", "T").replace(/Z?$/, "Z")) / 1000;
    const o = Number(c[oiI]),
      u = Number(c[ouI]),
      r = Number(c[trI]);
    // 归档里的空值写作带引号的空串，要先去掉引号再判断。
    if (!(r > 0) && c[trI].replace(/"/g, "").trim() === "") ratioEmpty++;
    if (!Number.isInteger(t) || !(o > 0) || !(u > 0) || !(r > 0)) continue;
    // 2021 年的归档每行重复两次且取值相同，去重后计数。
    if (seenInFile.has(t)) continue;
    seenInFile.add(t);
    validInDay++;
    driftItems.push({
      t,
      day,
      cls: classifyRow({ t, oi: o, oiUsd: u, ratio: r }, k5),
    });
  }
  validPerDay.set(day, validInDay);
  if (validInDay === 0 && ratioEmpty > 0) emptyRatioDays.push(day);
}
const skippedDays = [...fiveDays]
  .filter((d) => (validPerDay.get(d) ?? 0) === 0)
  .sort();
const driftSummary = summarizeDrift(driftItems);
// 行级区间与日区间由 pmi-drift.ts 的 summarizeDrift 计算。

// A. 精确核对
const agg = new Map<number, { v: number; tbv: number; n: number }>();
for (const [t, b] of k5) {
  const h = Math.floor(t / 3600) * 3600;
  const g = agg.get(h) ?? { v: 0, tbv: 0, n: 0 };
  g.v += b.v;
  g.tbv += b.tbv;
  g.n++;
  agg.set(h, g);
}
const bar1h = new Map<number, { v: number; tbv: number }>();
for (const r of d
  .prepare(
    "SELECT t,v,tbv FROM pmi_bars WHERE source='binance-futures' AND tbv IS NOT NULL",
  )
  .all() as { t: number; v: number; tbv: number }[])
  bar1h.set(r.t, { v: r.v, tbv: r.tbv });
let exactHours = 0,
  maxRelVolume = 0,
  maxRelTbv = 0,
  maxShareDiff = 0;
for (const [h, g] of agg) {
  if (g.n !== 12) continue;
  const bar = bar1h.get(h);
  if (!bar || !(bar.v > 0)) continue;
  exactHours++;
  maxRelVolume = Math.max(maxRelVolume, Math.abs(g.v - bar.v) / bar.v);
  maxRelTbv = Math.max(maxRelTbv, Math.abs(g.tbv - bar.tbv) / bar.tbv);
  maxShareDiff = Math.max(
    maxShareDiff,
    Math.abs(g.tbv / g.v - bar.tbv / bar.v),
  );
}
const expectedDays =
  Math.round(
    (Date.parse("2026-12-03T00:00:00Z") - Date.parse("2021-01-01T00:00:00Z")) /
      86400000,
  ) + 1;
// 重点月份全月保留；分层抽样清单之外的日期是早前核对时补下的。
const focusMonths: Record<string, number> = {};
for (const day of fiveDays) {
  const m = day.slice(0, 7);
  if (m === "2026-08" || m === "2025-12")
    focusMonths[m] = (focusMonths[m] ?? 0) + 1;
}
let sampledDays = 0;
try {
  const m5 = JSON.parse(
    fs.readFileSync(`${dir5}/manifest-r10.json`, "utf8"),
  ) as { results?: { path?: string }[] };
  const s = new Set<string>();
  for (const r of m5.results ?? []) {
    const day = r.path?.match(/(\d{4}-\d{2}-\d{2})\.zip$/)?.[1];
    if (day && fiveDays.has(day)) s.add(day);
  }
  sampledDays = s.size;
} catch {
  sampledDays = 0;
}
const crossCheck = {
  exact: {
    method: "1 小时 K 线 tbv ÷ v 对比同小时 12 根 5 分钟 K 线的 tbv 与 v 求和",
    hours: exactHours,
    maxRelativeVolumeDiff: maxRelVolume,
    maxRelativeTbvDiff: maxRelTbv,
    maxShareDiff,
  },
  drift: {
    method:
      "逐行对候选偏移 −900…+900 秒的 5 分钟 K 线：主判据 takerRatio（r÷(1+r) 对 tbv÷v），辅判据隐含标记价（oiUsd÷oi 对收盘价）；都要求最佳值低于上限且次佳值大于最佳的 3 倍，都可信却不一致时取 takerRatio",
    thresholds: {
      takerCap: TAKER_CAP,
      priceCap: PRICE_CAP,
      margin: MARGIN,
      minDayRows: MIN_DAY_ROWS,
      shiftedDayShare: SHIFTED_DAY_SHARE,
      normalDayShare: NORMAL_DAY_SHARE,
    },
    fiveMinuteFiles: fiveFiles,
    fiveMinuteDays: fiveDays.size,
    expectedDays,
    dayCoverage: fiveDays.size / expectedDays,
    focusMonths,
    extraDays: Math.max(0, fiveDays.size - sampledDays),
    contiguousBlocks: longBlocks,
    skippedDays: {
      count: skippedDays.length,
      emptyTakerRatio: emptyRatioDays.length,
      first: skippedDays[0] ?? null,
      last: skippedDays.at(-1) ?? null,
    },
    ...driftSummary,
  },
  supersededMethods: [
    {
      what: "按日比较「takerRatio 算术平均 > 1」与「日总量 tbv÷v > 0.5」的方向",
      result: "2034 天一致 44.2%",
      whyInvalid: "比率的算术平均不等于总量的比；44% 是方法错误，不是数据错误。",
    },
    {
      what: "小时 tbv÷v 是否落在同小时 12 个 5 分钟占比的 [最小, 最大] 区间内",
      result: "45336 小时里 45334 小时落在区间内（99.9956%），错位一小时对照组 99.23%",
      whyInvalid:
        "区间中位宽度 34.6 个百分点，落进去很容易；且标签漂移 ±5 分钟不会离开同一小时，该检验对漂移不敏感。",
    },
    {
      what: "本轮第一版漂移判定：只用隐含标记价，再把 takerRatio 当确认项",
      result: "可判定 205787 行，偏移 +300 占 29.5%，takerRatio 确认 62.9%",
      whyInvalid:
        "价格法在剧烈波动时会把约 7% 的行误判到 ±600/±900 秒；takerRatio 在 2025-09 至 2026-03 与 K 线的占比差约 0.001，固定阈值 0.0001 会把它当噪声。已改为双判据加相对阈值。",
    },
  ],
  decision: {
    what: "记录并持续监测，不修改引擎读取规则",
    why: "漂移只有 0 与 +300 秒两种（其余偏移为判别噪声）；决策时点 = 整点 + 900 秒、入场 = 决策后第一根小时开盘，状态内容最晚 t+300 早于决策与入场，不构成前视。",
    cost: "漂移期内账户比与 OI 描述标签后 0–5 分钟的快照、价格取整点收盘，页面描述性展示最多 5 分钟口径差；没有用后移 300 秒的标签重跑研究。",
    rejected: "给指标读取加 300 秒余量会让读数晚 15 分钟（取样网格 15 分钟）且不带来完整性收益，故不采用。",
  },
  note: "只用于发现数据问题，不进入引擎，也不改变任何状态",
};
const pct = (x: number | null) =>
  x == null ? "—" : (x * 100).toFixed(4) + "%";
const report = {
  generatedAt: new Date().toISOString(),
  scope: "本地真实公开归档；生产另有只读审计",
  dataVersion: inputHash.digest("hex"),
  coverage,
  failures,
  crossCheck,
  health: refreshDataHealth(),
  availability: "采样/收盘/结算+15min estimated；不是实际历史发布时间",
  rawArchiveManifestHash: createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex"),
  storage: d
    .prepare(
      "SELECT page_count*page_size bytes FROM pragma_page_count(),pragma_page_size()",
    )
    .get(),
};
fs.mkdirSync("docs/pmi/results", { recursive: true });
fs.writeFileSync(
  "docs/pmi/results/data-audit.json",
  JSON.stringify(report, null, 2),
);
const drift = crossCheck.drift;
const driftRanges = drift.ranges
  .map((r) =>
    r.from === r.to
      ? `${r.from}（${r.days} 天）`
      : `${r.from} 至 ${r.to}（${r.days} 天）`,
  )
  .join("、");
const driftMixed = drift.mixedDays.length
  ? drift.mixedDays
      .slice(0, 8)
      .map(
        (x) =>
          `${x.day}（${x.shifted}/${x.classified}，${(x.share * 100).toFixed(1)}%）`,
      )
      .join("、") +
    (drift.mixedDays.length > 8
      ? ` 等共 ${drift.mixedDays.length} 天，完整列表见 data-audit.json`
      : "")
  : "无";
const firstNonNormal =
  [drift.firstShiftedDay, drift.mixedDays[0]?.day]
    .filter((x): x is string => !!x)
    .sort()[0] ?? null;
const firstNonNormalKind = drift.mixedDays[0]?.day === firstNonNormal ? "混合日" : "漂移日";
const lastMixed = drift.mixedDays.at(-1)?.day ?? "—";
const firstNonNormalMonth = firstNonNormal?.slice(0, 7) ?? "9999-99";
let earlyMaxShare = 0,
  earlyMaxMonth = "—",
  earlyOtherMax = 0,
  earlyOtherMonth = "—";
for (const [m, v] of Object.entries(drift.byMonth)) {
  if (m >= firstNonNormalMonth || !(v.classified > 0)) continue;
  const s = v.o300 / v.classified;
  if (s > earlyMaxShare) {
    earlyMaxShare = s;
    earlyMaxMonth = m;
  }
  const o = v.other / v.classified;
  if (o > earlyOtherMax) {
    earlyOtherMax = o;
    earlyOtherMonth = m;
  }
}
const blockText = drift.contiguousBlocks
  .map((b) => `${b.from} 至 ${b.to}（${b.days} 天）`)
  .join("、");
const driftMonths = Object.entries(drift.byMonth)
  .filter(([m]) => m >= "2025-08")
  .map(
    ([m, v]) =>
      `|${m}|${v.rows}|${v.classified}|${v.o0}|${v.o300}|${v.other}|${pct(v.classified ? v.o300 / v.classified : null)}|`,
  )
  .join("\n");
fs.writeFileSync(
  "docs/PMI_DATA_AUDIT.md",
  `# BTC PMI 数据审计\n\n生成：${report.generatedAt}。数据版本：${report.dataVersion}。实际审计范围为本地归档，生产只读核查单独记录。\n\n|数据|首条 UTC|末条 UTC|有效条数|跨度内覆盖|缺口数|\n|---|---|---|---:|---:|---:|\n${coverage.map((c) => `|${c.metric}|${c.first}|${c.last}|${c.n}|${(c.coverage * 100).toFixed(3)}%|${c.gaps.length}|`).join("\n")}\n\n全部缺失区间、失败URL、校验摘要见 [data-audit.json](pmi/results/data-audit.json)。请求失败 ${failures.length} 个，未填零或插值。归档按表头解析，时点保持原值；数据库保存15m精确样本，原始ZIP保留5m全量。小时研究采用同源历史。\n\n历史 available_at 是估算延迟，所有严格实时结论受此限制。现货2025起微秒时间戳已归一秒；资金费归档包含每次真实结算周期。ETF没有可靠发布时间则排除精确回放。OI未复用旧整点回写结果。\n\n## 交叉核对（R10，不进入引擎）\n\n### A. 主动买入量精确核对\n\n1 小时 K 线的 \`tbv ÷ v\` 对比同小时 12 根 5 分钟 K 线的主动买入量与成交量求和：${exactHours} 个小时，成交量最大相对差 ${maxRelVolume.toExponential(2)}、主动买入量最大相对差 ${maxRelTbv.toExponential(2)}、占比最大绝对差 ${maxShareDiff.toExponential(2)}。\n\n结论：合约与现货的主动买入量（tbv）来自交易所 K 线归档且内部自洽，引擎的 perpFlow / spotFlow 不需要因交叉核对而重做。\n\n### B. 归档标签漂移（新发现）\n\n归档 metrics 的 \`create_time\` 标签并不稳定：部分行的内容实际对应标签之后 5 分钟（正常日 T 行描述 [T−300, T)，漂移行 T 行描述 [T, T+300)）。判别方法（逐行，候选偏移 −900…+900 秒，各自对到一根 5 分钟 K 线）：主判据是 takerRatio，\`r ÷ (1+r)\` 对该 K 线的 \`tbv ÷ v\`；辅判据是隐含标记价，\`oiUsd ÷ oi\` 对该 K 线收盘价。两个判据都要求「最佳值低于上限、且次佳值大于最佳的 3 倍」才记为可信；都可信却不一致时取 takerRatio。2025-09 至 2026-03 这段 takerRatio 与 K 线的占比差约 0.001（其它时段小于 0.00001），用绝对阈值会漏判，所以用相对判据。\n\n|口径|数值|\n|---|---:|\n|5 分钟 K 线覆盖|${drift.fiveMinuteDays} / ${drift.expectedDays} 天（${(drift.dayCoverage * 100).toFixed(1)}%）；其中按连续日期补下 ${blockText}，其余按每 3 天取 1 天；2026-08 与 2025-12 两个重点月都在连续段内|\n|未参与判定的抽样日|${drift.skippedDays.count} 天（${drift.skippedDays.first} 至 ${drift.skippedDays.last}），其中 ${drift.skippedDays.emptyTakerRatio} 天的 takerRatio 列整列为空|\n|去重后的 metrics 行数|${drift.rows}|\n|可判定 / 不可判定|${drift.classified} / ${drift.ambiguous}|\n|判定为偏移 0 秒|${drift.offsets["0"] ?? 0}|\n|判定为偏移 +300 秒|${drift.offsets["300"] ?? 0}|\n|其余偏移（−900…+900 秒里的其它值）|${drift.beyond300.count}（${pct(drift.beyond300.share)}）|\n|内容晚于标签 5 分钟的占比|${pct(drift.shiftedShare)}|\n|takerRatio 可判定 / 隐含标记价可判定|${drift.takerConfident} / ${drift.priceConfident}|\n|两个判据都可判定 / 一致 / 不一致|${drift.bothConfident} / ${drift.agree} / ${drift.disagree}|\n|按日：正常 / 漂移 / 混合 / 可判定行不足|${drift.days.normal} / ${drift.days.shifted} / ${drift.days.mixed} / ${drift.days.thin}|\n|漂移日区间|${driftRanges}|\n|混合日|${driftMixed}|\n|行级漂移区间数（间隔 ≤1 小时合并）|${drift.segments}（最长 10 段见 data-audit.json）|\n\n漂移不是全程存在：第一个非正常日是 ${firstNonNormal}（${firstNonNormalKind}，漂移行占 ${pct(drift.mixedDays[0]?.share ?? null)}）；此前抽到的每一天都归为正常日（当日漂移行占比不超过 5%），各月 +300 占比最高 ${pct(earlyMaxShare)}（${earlyMaxMonth}）。漂移日共 ${drift.shiftedDayCount} 天，最早 ${drift.firstShiftedDay ?? "—"}、最晚 ${drift.lastShiftedDay ?? "—"}；混合日最晚 ${lastMixed}。2025-08 起的逐月结构：\n\n|月份|行数|可判定|偏移 0|+300|其它|+300 占比|\n|---|---:|---:|---:|---:|---:|---:|\n${driftMonths}\n\n全部月份与行级区间见 data-audit.json 的 \`crossCheck.drift.byMonth\`、\`ranges\`、\`longestSegments\`。\n\n影响范围：引擎读取的是 OI 与三个账户比（同一行，取值互相一致），漂移行上这些读数对应标签后 5 分钟；takerRatio 引擎装载但不读取；K 线、资金费不受影响。本轮重点研究的 2026-08-19 前后整段、以及 87,000 美元附近至 2026-11-15 都落在漂移期内；2026-11-16 起回到正常。\n\n### C. 影响评估与决定\n\n**不构成前视**：决策时点 = 整点 + 900 秒，入场 = 决策后第一根小时开盘（\`evaluateTrade\`）。判定出的偏移只有 0 与 +300 秒两种（其余偏移合计 ${drift.beyond300.count} 行，占 ${pct(drift.beyond300.share)}；它们在 ${firstNonNormal} 之前的正常期同样出现，各月占比最高 ${pct(earlyOtherMax)}（${earlyOtherMonth}），所以判为判别噪声而不是新的标签口径），状态内容最晚到 t+300，早于决策时点与入场价。\n\n**代价**：漂移期内账户比与 OI 描述的是标签后 0–5 分钟的快照，而价格取整点收盘，页面描述性展示最多有 5 分钟口径差。没有用「把漂移行的时间标签后移 300 秒」重跑研究，因此不对研究结论的稳健性作额外声明。\n\n**决定**：记录并持续监测，不修改引擎读取规则。曾考虑给指标读取加 300 秒安全余量，但取样网格是 15 分钟，加余量会让读数晚 15 分钟且不带来完整性收益，故不采用。${lastMixed <= (drift.lastShiftedDay ?? "") ? `漂移日最晚 ${drift.lastShiftedDay}，此后到数据末尾的抽样日都归为正常日` : `混合日最晚 ${lastMixed}`}，说明标签口径会来回切换，监测要持续。\n\n### 已废弃的三个方法\n\n1. 按日比较「takerRatio 算术平均 > 1」与「日总量 tbv÷v > 0.5」的方向，得到 44.2% 一致率——比率的算术平均不等于总量的比，44% 是方法错误而不是数据错误。\n2. 小时占比是否落在同小时 12 个 5 分钟占比的 [最小, 最大] 区间内（99.9956% 落入，错位对照组 99.23%）——区间中位宽度 34.6 个百分点，落进去很容易，且标签漂移不离开同一小时，该检验对漂移不敏感。\n3. 本轮第一版漂移判定只用隐含标记价，得出「可判定 205787 行、偏移 +300 占 29.5%、takerRatio 确认 62.9%」——价格法在剧烈波动时会把约 7% 的行误判到 ±600/±900 秒，且把 takerRatio 当确认项而不是判据；已改为现在的双判据。\n\n旧报告里的 44.2%、99.9956%，以及第一版漂移判定的 29.5% 与 62.9%，都不要引用；本节与 data-audit.json 的 \`crossCheck\` 为替换关系。\n\n本地数据库 ${JSON.stringify(report.storage)}；只增加PMI表，不改变旧表及清理期限。原始ZIP由SHA256校验和ZIP CRC验证，可重试和断点续传。\n\n生产只读审计：部署目录20261130005057-77115202d7，服务active，schema14，数据库338MB，磁盘可用25GB。BTC永续1h 17534根；现货1h 2802根；OI44893根；资金费2190条。没有运行生产迁移或部署。最近日志可见旧采集器补缺及浏览器错误，未将这些当作PMI问题。\n\n本地fapi返回451；生产4类REST均200。2026-12-02逐字段96个15m重叠点：OI最大绝对差0 BTC；全账户ratio最大差0.00080064；大户账户0.00103965；大户持仓0.000048。账户比差异超出单纯ratio四位小数舍入，可能包含账户占比舍入，原因尚未完全证实；不覆盖任一来源、不宣称逐值相等。需要持续对账及修订追踪。\n\n数据语义参考：[Binance USDⓈ-M官方文档](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data)、[官方归档说明](https://github.com/binance/binance-public-data)。账户是净多/净空账户数量，大户按保证金余额前20%定义；不能反推散户净资金。\n`,
);
console.log(
  JSON.stringify(
    {
      coverage: coverage.map(({ gaps, ...r }) => ({ ...r, gaps: gaps.length })),
      failures: failures.length,
      exact: crossCheck.exact,
      drift: {
        fiveMinuteDays: drift.fiveMinuteDays,
        expectedDays: drift.expectedDays,
        rows: drift.rows,
        classified: drift.classified,
        ambiguous: drift.ambiguous,
        offsets: drift.offsets,
        shiftedShare: drift.shiftedShare,
        beyond300: drift.beyond300,
        takerConfident: drift.takerConfident,
        priceConfident: drift.priceConfident,
        bothConfident: drift.bothConfident,
        agree: drift.agree,
        disagree: drift.disagree,
        days: drift.days,
        shiftedDayCount: drift.shiftedDayCount,
        firstShiftedDay: drift.firstShiftedDay,
        lastShiftedDay: drift.lastShiftedDay,
        ranges: drift.ranges,
        mixedDays: drift.mixedDays,
        segments: drift.segments,
        longestSegmentHours: drift.longestSegments[0]?.hours ?? 0,
      },
      storage: report.storage,
    },
    null,
    2,
  ),
);
