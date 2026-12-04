import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { getDb } from "../../src/lib/server/db.ts";
import { readRaw } from "../../src/lib/pmi/adapters.ts";
import { computeFrames } from "../../src/lib/pmi/features.ts";
import { stateTimeline } from "../../src/lib/pmi/state.ts";
import {
  trials,
  evaluateTrade,
  selectEvents,
  summarize,
  splitAt,
  comparePairs,
  bhAdjust,
  STUDY_END,
  PRIMARY,
  PRIMARY_HORIZON,
} from "../../src/lib/pmi/research.ts";
import type { Trade } from "../../src/lib/pmi/research.ts";
import { median } from "../../src/lib/pmi/math.ts";
import { RULES } from "../../src/lib/pmi/rules.ts";
const started = Date.now(),
  end = STUDY_END,
  from = Date.parse("2021-01-01T00:00:00Z") / 1000;
const raw = readRaw(from, end, true),
  bars = new Map(raw.perp.map((b) => [b.t, b]));
console.log({
  loaded: {
    metrics: raw.metrics.length,
    perp: raw.perp.length,
    spot: raw.spot.length,
    funding: raw.funding.length,
  },
});
const frames = computeFrames(raw, from, end);
const states = stateTimeline(frames);
console.log({ frames: frames.length, elapsedMs: Date.now() - started });
const experiments = trials(frames, states),
  costs = [0.0006, 0.0015, 0.003];
const monthOf = (t: number) => {
  const d = new Date(t * 1000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
type Row = {
  family: string;
  id: string;
  description: string;
  direction: number;
  horizon: number;
  split: string;
  primary: boolean;
  stats: ReturnType<typeof summarize>;
  controls: Record<string, ReturnType<typeof comparePairs>>;
  q: number | null;
  qPrimary: number | null;
  verdict: string;
  costSensitivity: { cost: number; mean: number | null }[];
};
const rows: Row[] = [];
const tradeCache = new Map<string, Trade | null>();
const trade = (i: number, h: number, dir: 1 | -1) => {
  const key = `${i}/${h}/${dir}`;
  if (!tradeCache.has(key))
    tradeCache.set(
      key,
      evaluateTrade(bars, raw.funding, frames[i].asOf, h, dir),
    );
  return tradeCache.get(key)!;
};
for (const experiment of experiments) {
  for (const horizon of RULES.horizons) {
    const events = selectEvents(frames, experiment.active, horizon);
    for (const split of ["train", "validation", "retrospective"]) {
      const indices = events.filter(
        (i) =>
          splitAt(frames[i].asOf) === split &&
          splitAt(frames[i].asOf + (horizon + 1) * 3600) === split,
      );
      const signal = indices.flatMap((i) => {
        const t = trade(i, horizon, experiment.direction);
        return t ? [t] : [];
      });
      const controls: Row["controls"] = {};
      for (const kind of [
        "unconditional",
        "matched",
        "price-only",
        "funding-only",
        "ratio-only",
      ]) {
        const pairs: { signal: Trade; control: Trade; cluster?: number }[] = [],
          used: { entry: number; exit: number }[] = [...signal];
        for (const i of indices) {
          const a = trade(i, horizon, experiment.direction);
          if (!a) continue;
          const f = frames[i];
          // Pick closest earlier control in same calendar quarter; no future outcomes used for matching.
          for (let j = i - horizon - 2; j >= Math.max(0, i - 90 * 24); j--) {
            const g = frames[j];
            if (
              splitAt(g.asOf) !== split ||
              Math.floor(g.asOf / (90 * 86400)) !==
                Math.floor(f.asOf / (90 * 86400))
            )
              continue;
            if (
              kind === "matched" &&
              (g.background !== f.background ||
                g.sigma == null ||
                f.sigma == null ||
                Math.floor(Math.log2(g.sigma) * 2) !==
                  Math.floor(Math.log2(f.sigma) * 2) ||
                Math.floor(g.asOf / 3600) % 24 !==
                  Math.floor(f.asOf / 3600) % 24)
            )
              continue;
            if (
              kind === "matched" &&
              experiment.family === "PMI-06" &&
              (g.z4 == null ||
                f.z4 == null ||
                Math.floor(g.z4 * 2) !== Math.floor(f.z4 * 2) ||
                !g.perpFlow ||
                !f.perpFlow ||
                Math.floor(Math.log2(g.perpFlow.volume)) !==
                  Math.floor(Math.log2(f.perpFlow.volume)))
            )
              continue;
            if (
              kind === "price-only" &&
              g.local !== (experiment.direction === 1 ? "up" : "down")
            )
              continue;
            if (
              kind === "funding-only" &&
              (g.funding?.f8 == null ||
                (experiment.direction === 1
                  ? g.funding.f8 >= 0
                  : g.funding.f8 <= 0))
            )
              continue;
            if (
              kind === "ratio-only" &&
              (g.accounts.all.share == null ||
                (experiment.direction === 1
                  ? g.accounts.all.share.long > 0.2
                  : g.accounts.all.share.long < 0.8))
            )
              continue;
            const b = trade(j, horizon, experiment.direction);
            if (
              !b ||
              b.net == null ||
              used.some((u) => b.entry < u.exit && b.exit > u.entry)
            )
              continue;
            pairs.push({ signal: a, control: b, cluster: monthOf(f.asOf) });
            used.push(b);
            break;
          }
        }
        controls[kind] = comparePairs(pairs);
      }
      const stats = summarize(signal);
      rows.push({
        family: experiment.family,
        id: experiment.id,
        description: experiment.description,
        direction: experiment.direction,
        horizon,
        split,
        stats,
        controls,
        primary:
          PRIMARY[experiment.family] === experiment.id &&
          horizon === PRIMARY_HORIZON,
        q: null,
        qPrimary: null,
        // the same wording the acceptance audit uses, so the table and the gates can never disagree
        verdict:
          stats.netN < 30
            ? "样本不足"
            : "无可证明优势（未通过全部预注册门槛）",
        costSensitivity: costs.map((cost) => ({
          cost,
          mean: stats.mean == null ? null : stats.mean + RULES.cost - cost,
        })),
      });
    }
  }
  console.log({ experiment: experiment.id, rows: rows.length });
}
// Entire family, all horizons/directions/splits/baselines. No omitted negative controls.
for (const family of new Set(rows.map((r) => r.family))) {
  const list = rows.filter((r) => r.family === family),
    tests = list.flatMap((r) =>
      Object.entries(r.controls).map(([key, c]) => ({ r, key, p: c.p })),
    ),
    q = bhAdjust(tests.map((t) => t.p));
  tests.forEach((t, i) => {
    if (t.key === "matched") t.r.q = q[i];
  });
}
// The pre-registered primary family gets its own correction. A smaller family never relaxes the gate:
// promotion requires q < 0.05 in both families.
const primaryRows = rows.filter(
  (r) => r.primary && r.split === "retrospective",
);
const primaryQ = bhAdjust(primaryRows.map((r) => r.controls.matched.p));
primaryRows.forEach((r, i) => (r.qPrimary = primaryQ[i]));

// R2: how often each state occurs, so "the market is in S03" can be read against its base rate.
const baseRatesFor = (fromT: number) => {
  const ids = [
    "S00",
    ...Array.from({ length: 12 }, (_, i) => "S" + String(i + 1).padStart(2, "0")),
    "unknown",
    "conflict",
  ];
  const window = frames
    .map((f, i) => ({ f, i }))
    .filter((x) => x.f.asOf >= fromT);
  const out: Record<
    string,
    {
      hours: number;
      share: number;
      runs: number;
      independentEvents24h: number;
      medianRunHours: number | null;
    }
  > = {};
  for (const id of ids) {
    const runs: number[] = [];
    let n = 0;
    for (const x of window) {
      if (states[x.i].primary === id) n++;
      else if (n) {
        runs.push(n);
        n = 0;
      }
    }
    if (n) runs.push(n);
    const hours = runs.reduce((s, v) => s + v, 0);
    out[id] = {
      hours,
      share: window.length ? hours / window.length : 0,
      runs: runs.length,
      independentEvents24h: selectEvents(
        frames,
        (_, i) => frames[i].asOf >= fromT && states[i].primary === id,
        24,
      ).length,
      medianRunHours: median(runs),
    };
  }
  return out;
};
const baseRates = {
  full: baseRatesFor(from),
  last12Months: baseRatesFor(end - 365 * 86400),
};
// Strict forward requirement remains unmet, even where retrospective statistics look favorable.
const snapshots = ["2026-08-19", "2026-09-23", "2026-11-01", "2026-12-02"].map(
  (day) => {
    const t = Date.parse(day + "T12:15:00Z") / 1000,
      i = frames.findIndex((f) => f.asOf === t),
      f = frames[i];
    return {
      day,
      status: f?.price != null ? "observed" : "missing",
      frame: f ?? null,
      state: states[i] ?? null,
      knownCase: true,
      notUnbiasedHoldout: true,
    };
  },
);
const september = raw.perp.filter(
  (b) =>
    b.t >= Date.parse("2026-09-01T00:00:00Z") / 1000 &&
    b.t < Date.parse("2026-10-01T00:00:00Z") / 1000,
);
const near87 = september
  .filter((b) => b.l <= 87000 && b.h >= 87000)
  .map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
const cases = {
  snapshots,
  allSeptember87000Touches: near87,
  selection:
    "用户给定日期属已知案例；87000是否出现由真实high/low核查；不用于调参",
};
const delaySensitivity = [];
for (const delay of [300, 3600]) {
  const ff = computeFrames(raw, from, end, delay);
  const ss = stateTimeline(ff);
  delaySensitivity.push({
    delay,
    frames: ff.length,
    known: ss.filter((s) => s.primary !== "unknown").length,
    states: Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => {
        const id = "S" + String(i + 1).padStart(2, "0");
        return [id, ss.filter((s) => s.tags.some((t) => t === id)).length];
      }),
    ),
    limitation:
      delay === 3600
        ? "60min可用延迟超过账户30min有效期，必须unknown"
        : "按5min估算可用；非实际发布时间",
  });
}
const walkForward = experiments.map((experiment) => ({
  id: experiment.id,
  family: experiment.family,
  years: [2022, 2023, 2024, 2025, 2026].map((year) => {
    const start = Date.UTC(year, 0, 1) / 1000 + 168 * 3600,
      stop = Math.min(end, Date.UTC(year + 1, 0, 1) / 1000 - 168 * 3600);
    const indices = selectEvents(frames, experiment.active, 24).filter(
      (i) => frames[i].asOf >= start && frames[i].asOf + 25 * 3600 < stop,
    );
    return {
      year,
      parameters: "fixed before evaluation; no parameter fitting",
      stats: summarize(
        indices.flatMap((i) => {
          const t = trade(i, 24, experiment.direction);
          return t ? [t] : [];
        }),
      ),
    };
  }),
}));
const sensitivities = [];
for (const [delay, windowDays] of [
  [300, 365],
  [3600, 365],
  [900, 90],
  [900, 180],
]) {
  const ff = computeFrames(raw, from, end, delay, windowDays),
    ss = stateTimeline(ff);
  sensitivities.push({
    delay,
    windowDays,
    results: trials(ff, ss).map((experiment) => ({
      id: experiment.id,
      family: experiment.family,
      stats: summarize(
        selectEvents(ff, experiment.active, 24)
          .filter((i) => splitAt(ff[i].asOf) === "retrospective")
          .flatMap((i) => {
            const t = evaluateTrade(
              bars,
              raw.funding,
              ff[i].asOf,
              24,
              experiment.direction,
            );
            return t ? [t] : [];
          }),
      ),
    })),
  });
  console.log({ sensitivity: { delay, windowDays } });
}
const counterexamples = selectEvents(
  frames,
  (f) => (f.accounts.all.share?.long ?? 0) >= 0.8,
  168,
).flatMap((i) => {
  const t = trade(i, 168, 1);
  return t
    ? [
        {
          asOf: frames[i].asOf,
          longShare: frames[i].accounts.all.share!.long,
          gross: t.gross,
          mae: t.mae,
          mfe: t.mfe,
          path:
            t.gross > 0
              ? t.mae < 0
                ? "先出现回撤、期末上涨"
                : "持有窗口未跌破入场价、期末上涨"
              : "期末未上涨",
          state: states[i].primary,
        },
      ]
    : [];
});
const automaticCases = {
  selection: "固定规则首次事件，按时间排序取前5；不筛选盈利大小",
  // independent events, never five consecutive hours of one move
  rising: selectEvents(
    frames,
    (f, i) => f.background === "up" && states[i].primary === "S05",
    24,
  )
    .slice(0, 5)
    .map((i) => ({ asOf: frames[i].asOf, price: frames[i].price, state: states[i] })),
  highLongCounterexamples: counterexamples,
  failedCandidates: selectEvents(
    frames,
    (_, i) => states[i].tags.includes("S11"),
    168,
  )
    .flatMap((i) => {
      const t = trade(i, 168, 1);
      return t && t.gross < 0
        ? [{ asOf: frames[i].asOf, price: frames[i].price, trade: t }]
        : [];
    })
    .slice(0, 5),
};
const audit = JSON.parse(
  fs.readFileSync("docs/pmi/results/data-audit.json", "utf8"),
);
const report = {
  version: RULES.researchVersion,
  algorithmVersion: RULES.version,
  generatedAt: new Date().toISOString(),
  createdAt: Math.floor(Date.now() / 1000),
  coverageEnd: new Date(end * 1000).toISOString(),
  codeCommit: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  codeDiffHash: createHash("sha256")
    .update(execFileSync("git", ["diff"]))
    .digest("hex"),
  dataVersion: audit.dataVersion,
  registration: "docs/pmi/RESEARCH_REGISTRATION.md",
  parameters: RULES,
  scope: "BTC only; retrospective estimated-availability research",
  primaryHypotheses: {
    horizon: PRIMARY_HORIZON,
    variants: PRIMARY,
    declaredAfter:
      "主假设族是在看过 pmi-study-1.0.1 结果之后定义的，按规格原文的默认措辞选取，不是按结果挑选；1.1.0 只延长数据，不改阈值，不构成前瞻验证",
  },
  bhFamily: {
    all: "每个族内：全部变体 × 4 个期限 × 3 个切分 × 5 类对照的 p 值一起做 BH 校正",
    primary:
      "10 个预注册主假设（每族 1 个变体、24h、最终回顾期）的 matched 对照 p 值单独做 BH 校正",
    gate: "晋级要求两族 q 都 < 0.05；主假设族更小并不放宽门槛",
  },
  baseRates,
  rows,
  cases,
  automaticCases,
  walkForward,
  sensitivities,
  delaySensitivity,
  performance: {
    elapsedMs: Date.now() - started,
    rssMB: process.memoryUsage().rss / 1048576,
  },
  verdict: "尚无经过全部门槛及前瞻验证的交易优势",
  blockers: [
    "历史available_at估算，未核实当时实际发布时间",
    "归档资金费支付使用实际费率与结算周期，但结算标记价由同小时开盘代理，非交易所账单",
    "PMI-10多周期执行和独立前瞻交易尚未验证；不晋级预测性产品",
    "收益区间为事件重抽样；不同宏观子期依赖仍可能影响统计",
    "资金费12月归档尚未发布，其净收益记未知而非零",
  ],
  forwardValidated: false,
};
const json = JSON.stringify(report, null, 2);
fs.writeFileSync("docs/pmi/results/research.json", json);
getDb()
  .prepare("INSERT OR REPLACE INTO pmi_reports VALUES (?,?,?)")
  .run(report.version, Math.floor(Date.now() / 1000), json);
fs.writeFileSync(
  "docs/PMI_RESEARCH.md",
  `# BTC PMI 独立研究\n\n${report.verdict}。${report.generatedAt}。研究版本 ${report.version}，数据版本 ${report.dataVersion}。所有收益为名义仓位小数，报告不提供预测概率。\n\n登记在执行前提交，已知案例不作无偏样本外证据。共${experiments.length}个规则变体，${rows.length}个期限/切分结果。每个实验都保留失败和不足样本。\n\n|族|规则|期限h|最终回顾事件N/净收益N|均值|匹配对照差|q|结论|\n|---|---|---:|---:|---:|---:|---:|---|\n${rows
    .filter((r) => r.split === "retrospective")
    .map(
      (r) =>
        `|${r.family}|${r.id}|${r.horizon}|${r.stats.n}/${r.stats.netN}|${r.stats.mean == null ? "未知" : (r.stats.mean * 100).toFixed(3) + "%"}|${r.controls.matched.edge == null ? "未知" : (r.controls.matched.edge * 100).toFixed(3) + "%"}|${r.q ?? "未知"}|${r.verdict}|`,
    )
    .join(
      "\n",
    )}\n\n完整对照、CI、成本、MAE/MFE、样本覆盖、失败、延迟结果、案例原始值见 [research.json](pmi/results/research.json)。所有五类对照都记录，matched按同季度、趋势、波动区间与UTC小时匹配此前观测；无重复或持仓重叠对照。置信区间为固定种子非重叠事件重抽样；这不消除跨规则相关性，已按族BH调整。\n\n9月原始K线与87000相交共${near87.length}小时，不把该数字当成入场次数或优势。\n\n未完成与边界：\n${report.blockers.map((x) => "- " + x).join("\n")}\n\n没有独立可执行策略，最大回撤不适用。没有强平数据，价格下跌不能当强平发生。任何显著数值均须再经全部稳健性及前瞻验证，当前不输出买卖建议。\n`,
);
console.log({
  written: true,
  rows: rows.length,
  performance: report.performance,
});
