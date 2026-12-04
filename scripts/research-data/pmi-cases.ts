/**
 * Hourly case timelines for the two windows the user asked about. Same raw tables, same pure engine as the
 * page and the study; nothing here is used to pick parameters. Every hour of both windows is written to
 * cases.json, the markdown samples them and lists every state change.
 */
import fs from "node:fs";
import { readRaw } from "../../src/lib/pmi/adapters.ts";
import { computeFrames } from "../../src/lib/pmi/features.ts";
import { stateTimeline } from "../../src/lib/pmi/state.ts";
import { RULES, LABELS } from "../../src/lib/pmi/rules.ts";
import type { Frame, MarketState } from "../../src/lib/pmi/types.ts";

const windows = [
  {
    key: "august",
    name: "2026-08-19 前后的拉盘",
    from: Date.parse("2026-08-17T00:00:00Z") / 1000,
    to: Date.parse("2026-08-25T00:00:00Z") / 1000,
    step: 4,
  },
  {
    key: "autumn",
    name: "87,000 附近至 12 月初的下跌",
    from: Date.parse("2026-09-20T00:00:00Z") / 1000,
    to: Date.parse("2026-12-04T00:00:00Z") / 1000,
    step: 12,
  },
];
const spanFrom = windows[0].from - 460 * 86400,
  spanTo = windows[1].to;
const raw = readRaw(spanFrom, spanTo, true),
  frames = computeFrames(raw, spanFrom, spanTo),
  states = stateTimeline(frames);
console.log({ frames: frames.length, metrics: raw.metrics.length });

const bj = (t: number | null) =>
  t == null ? "—" : new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
const pc = (x: number | null | undefined) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);
const num = (x: number | null | undefined, d = 2) =>
  x == null ? "—" : x.toFixed(d);
const point = (f: Frame, s: MarketState) => ({
  asOf: f.asOf,
  t: f.confirmedAt,
  price: f.price,
  all: f.accounts.all.share?.long ?? null,
  topAccount: f.accounts.topAccount.share?.long ?? null,
  topPosition: f.accounts.topPosition.share?.long ?? null,
  oi: f.oi.value,
  oiChange24: f.oi.change24,
  fundingRate: f.funding?.rate ?? null,
  fundingIntervalHours: f.funding?.intervalHours ?? null,
  perpImbalance: f.perpFlow?.imbalance ?? null,
  spotImbalance: f.spotFlow?.imbalance ?? null,
  z4: f.z4,
  z24: f.z24,
  quadrant: f.quadrant,
  primary: s.primary,
  tags: s.tags,
  confirmedReversal: s.confirmedReversal,
});

const out: Record<string, unknown> = {
  generatedAt: new Date().toISOString(),
  rulesVersion: RULES.version,
  note: "已知结果的时间线，只作案例核查；不用于调参，也不构成无偏样本外证据",
  windows: {},
};
let md = `# BTC PMI 案例时间线\n\n生成：${out.generatedAt}，规则版本 ${RULES.version}。全部读数来自本地公开归档，逐小时重算；已知结果的时间线只作案例核查，不用于调参，也不构成无偏样本外证据。完整逐小时数据见 [cases.json](pmi/results/cases.json)。\n\n每行含义：永续收盘价；全账户 / 大户账户 / 大户持仓的多头占比（按账户或持仓口径，不是资金量）；未平仓合约数量与 24 小时变化；最近一次已结算费率；现货与合约 4 小时主动成交不平衡；当时的状态标签。\n`;

for (const w of windows) {
  const idx = frames
    .map((f, i) => ({ f, i }))
    .filter((x) => x.f.asOf >= w.from && x.f.asOf < w.to);
  const points = idx.map((x) => point(x.f, states[x.i]));
  (out.windows as Record<string, unknown>)[w.key] = {
    name: w.name,
    from: new Date(w.from * 1000).toISOString(),
    to: new Date(w.to * 1000).toISOString(),
    hours: points.length,
    points,
  };
  const changes: { asOf: number; from: string; to: string }[] = [];
  let previous: string | null = null;
  for (const p of points) {
    if (p.primary !== previous) {
      if (previous != null)
        changes.push({ asOf: p.asOf, from: previous, to: p.primary });
      previous = p.primary;
    }
  }
  const first = points[0],
    last = points.at(-1)!;
  const highs = points.filter((p) => p.price != null);
  const peak = highs.reduce((a, b) => ((b.price ?? 0) > (a.price ?? 0) ? b : a), highs[0]);
  const trough = highs.reduce((a, b) => ((b.price ?? 1e18) < (a.price ?? 1e18) ? b : a), highs[0]);
  md += `\n## ${w.name}\n\n${bj(w.from)} 至 ${bj(w.to)}（北京时间），共 ${points.length} 个小时。区间首尾收盘 ${first.price} → ${last.price}；最高 ${peak.price}（${bj(peak.t)}），最低 ${trough.price}（${bj(trough.t)}）。全账户多头占比 ${pc(first.all)} → ${pc(last.all)}；未平仓 ${first.oi == null ? "—" : Math.round(first.oi)} → ${last.oi == null ? "—" : Math.round(last.oi)} BTC。\n\n|时间|收盘|全账户多头|大户账户|大户持仓|OI|24h变化|已结算费率|合约不平衡|现货不平衡|状态|\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|\n`;
  md += points
    .filter((p, i) => i % w.step === 0 || p.primary !== (points[i - 1]?.primary ?? p.primary))
    .map(
      (p) =>
        `|${bj(p.t)}|${p.price ?? "—"}|${pc(p.all)}|${pc(p.topAccount)}|${pc(p.topPosition)}|${p.oi == null ? "—" : Math.round(p.oi)}|${p.oiChange24 == null ? "—" : `${(p.oiChange24 * 100).toFixed(2)}%`}|${p.fundingRate == null ? "—" : `${(p.fundingRate * 100).toFixed(4)}%`}|${num(p.perpImbalance)}|${num(p.spotImbalance)}|${p.primary}${p.confirmedReversal ? "（已确认转强/转弱）" : ""}|`,
    )
    .join("\n");
  md += `\n\n状态变化 ${changes.length} 次：${changes.map((c) => `${bj(c.asOf)} ${c.from}→${c.to}`).join("；") || "无"}。\n`;
}
md += `\n## 怎么读这张表\n\n- 状态标签是结构描述，不是方向预测。研究里 10 个预注册主假设没有一个通过晋级门槛（见 [PMI_RESEARCH.md](PMI_RESEARCH.md)）。\n- 多空占比按账户个数或持仓规模计算，不是资金量；不能由此反推散户净仓位。\n- 未平仓增加只说明有新增合约，不能判断是哪一方在开仓。\n- 资金费率是已结算值，按每次结算的实际周期归一；没有证据时保持未知，不填零。\n- 时间线包含区间内全部小时（包括与「理论」不符的时段），不按结果挑选。\n`;
fs.mkdirSync("docs/pmi/results", { recursive: true });
fs.writeFileSync("docs/pmi/results/cases.json", JSON.stringify(out, null, 2));
fs.writeFileSync("docs/PMI_CASES.md", md);
console.log({ written: true, windows: Object.keys(out.windows as object) });
