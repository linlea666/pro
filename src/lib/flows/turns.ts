/**
 * ETF 流向转变：连续净流出几天之后第一次明显净流入（或反过来），以及转向后连续 2 / 3 天同向。邮件提醒、命令行和
 * E48 研究（scripts/research-data/e48.ts）共用这一份。
 *
 * 只描述，不预测。E48（2026-11-13，TFTC 2024-01 起 712 个交易日，BTC 价格从数据公布后算起）：前面连续 ≥ 3 天
 * 流出后第一次流入 ≥ 1 亿 21 次、连续 2 天流入合计 ≥ 1 亿 22 次，之后 1 / 3 / 7 / 14 / 30 天的涨跌和所有日子
 * 都没有可证明的差别（|t| < 2），流出一侧同样；8/17 那次之后 30 天 +19%，2025-10-21、2026-01-12 那两次之后
 * 30 天 −24% / −26%。和 E26 一致：资金跟着价格走，不领先价格。
 */
import type { FlowDay } from "./stats.ts";

export const TURN_RULES = {
  /** |净流入| 小于它算“持平”：不算进连续天数，也不打断（几百万的进出是噪音） */
  flat: 2e7,
  /** 反方向至少连续这么多天，才叫“转向” */
  minPrior: 3,
  /** 转向第一天至少这么多（USD） */
  firstMin: 5e7,
  /** 第一天达到这个算“大额” */
  bigFirst: 1e8,
  /** 转向后连续 2 / 3 天，合计至少这么多 */
  confirmSum: 1e8,
};
export type TurnRules = typeof TURN_RULES;

export interface FlowRun {
  /** +1 流入，−1 流出 */
  side: 1 | -1;
  /** 天数（持平的日子不算） */
  n: number;
  sum: number;
  from: string;
  to: string;
}

/** 第 i 天所在的同向连续段，以及它之前那一段反向的；第 i 天持平时为 null。 */
export function runsAt(days: FlowDay[], i: number, flat = TURN_RULES.flat): { cur: FlowRun; prev: FlowRun | null } | null {
  const sideOf = (f: number) => (Math.abs(f) < flat ? 0 : f > 0 ? 1 : -1);
  const s = sideOf(days[i].flow);
  if (!s) return null;
  const walk = (start: number, side: number): { run: FlowRun | null; next: number } => {
    let j = start;
    let n = 0;
    let sum = 0;
    let from = "";
    let to = "";
    for (; j >= 0; j--) {
      const t = sideOf(days[j].flow);
      if (t === 0) continue;
      if (t !== side) break;
      if (!n) to = days[j].day;
      from = days[j].day;
      n++;
      sum += days[j].flow;
    }
    return { run: n ? { side: side as 1 | -1, n, sum, from, to } : null, next: j };
  };
  const a = walk(i, s);
  const b = walk(a.next, -s);
  return { cur: a.run!, prev: b.run };
}

export type TurnKind = "first" | "confirm2" | "confirm3";

export interface FlowTurn {
  kind: TurnKind;
  day: string;
  /** 这一天的净流入 */
  flow: number;
  cur: FlowRun;
  prev: FlowRun;
  /** 第一天达到 bigFirst */
  big: boolean;
}

/** 第 i 天是不是一次转向（第一天）或转向后的第 2 / 3 天；都不是时为 null。 */
export function flowTurnAt(days: FlowDay[], i: number, rules: TurnRules = TURN_RULES): FlowTurn | null {
  const r = runsAt(days, i, rules.flat);
  if (!r || !r.prev || r.prev.n < rules.minPrior) return null;
  const { cur, prev } = r;
  const flow = days[i].flow;
  if (cur.n === 1 && Math.abs(flow) >= rules.firstMin) return { kind: "first", day: days[i].day, flow, cur, prev, big: Math.abs(flow) >= rules.bigFirst };
  if ((cur.n === 2 || cur.n === 3) && Math.abs(cur.sum) >= rules.confirmSum) {
    const first = days.find((d) => d.day === cur.from)!.flow;
    return { kind: cur.n === 2 ? "confirm2" : "confirm3", day: days[i].day, flow, cur, prev, big: Math.abs(first) >= rules.bigFirst };
  }
  return null;
}

const H = 3600;
const DAY = 86400;
const dayT = (day: string, h = 0) => Date.parse(`${day}T00:00:00Z`) / 1000 + h * H;
/** 某个美东交易日的数字大约什么时候能拿到：第二天 UTC 12:00（TFTC 每天 UTC 10:00 汇总，本站每小时取一次） */
export const knownAt = (day: string) => dayT(day, 36);
export const AFTER_DAYS = [7, 30];

export interface TurnCase {
  day: string;
  flow: number;
  sum: number;
  prevN: number;
  /** BTC 从数字公布后起 7 / 30 天的涨跌（小数），还没到为 null */
  after: (number | null)[];
}

export interface TurnHistory {
  /** 同方向、同类的历史转向（不含 `beforeDay` 当天及以后），旧到新 */
  cases: TurnCase[];
  /** 每年约几次 */
  perYear: number;
  /** 7 / 30 天后上涨的比例：同类、所有日子 */
  upPct: (number | null)[];
  baseUpPct: (number | null)[];
}

/**
 * 历史上同一类（kind 和方向）的转向，以及之后 BTC 的涨跌。`priceAt(t)` 给 t 时刻（Unix 秒，整点）的价格。
 * 起点是数字大约公布的时刻（`knownAt`），不是那天收盘，所以“公布时价格已经走掉的那段”不算。
 */
export function turnHistory(days: FlowDay[], kind: TurnKind, side: 1 | -1, priceAt: (t: number) => number | null, beforeDay: string, rules: TurnRules = TURN_RULES): TurnHistory {
  const change = (t0: number, h: number) => {
    const a = priceAt(t0);
    const b = priceAt(t0 + h * DAY);
    return a && b ? b / a - 1 : null;
  };
  const cases: TurnCase[] = [];
  const all: (number | null)[][] = [];
  for (let i = 0; i < days.length && days[i].day < beforeDay; i++) {
    const t0 = knownAt(days[i].day);
    all.push(AFTER_DAYS.map((h) => change(t0, h)));
    const x = flowTurnAt(days, i, rules);
    if (!x || x.kind !== kind || x.cur.side !== side) continue;
    cases.push({ day: x.day, flow: x.flow, sum: x.cur.sum, prevN: x.prev.n, after: AFTER_DAYS.map((h) => change(t0, h)) });
  }
  const up = (rows: (number | null)[][], k: number) => {
    const v = rows.map((r) => r[k]).filter((x): x is number => x != null);
    return v.length ? (v.filter((x) => x > 0).length / v.length) * 100 : null;
  };
  const span = days.length > 1 ? (dayT(days[days.length - 1].day) - dayT(days[0].day)) / DAY / 365 : 0;
  return {
    cases,
    perYear: span > 0 ? cases.length / span : 0,
    upPct: AFTER_DAYS.map((_, k) => up(cases.map((c) => c.after), k)),
    baseUpPct: AFTER_DAYS.map((_, k) => up(all, k)),
  };
}

// ---------------------------------------------------------------- 文案

const yi = (usd: number, sign = true) => {
  const s = sign ? (usd > 0 ? "+" : usd < 0 ? "−" : "") : "";
  const a = Math.abs(usd);
  return a >= 1e8 ? `${s}${(a / 1e8).toFixed(2)} 亿` : `${s}${Math.round(a / 1e4).toLocaleString("en-US")} 万`;
};
export const fmtFlow = yi;
const md = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
const w = (side: number) => (side > 0 ? "流入" : "流出");

/** 页面和邮件唯一能说的方向句（E48，同 E26）。 */
export const TURN_FACTS = {
  noEdge:
    "研究（E48，2024-01 起）：连续流出后转为流入、或连续流入后转为流出，之后 1–30 天 BTC 的涨跌和所有日子都没有可证明的差别；8/17 那次之后 30 天 +19%，2025-10-21、2026-01-12 两次同样的转向之后 30 天 −24% / −26%。资金跟着价格走，转向说明美国买盘变了，不说明接下来会涨或跌。",
  delay:
    "流入数字要等美股收盘后发行方公布，本站的数据源（TFTC）每天北京时间 18:00 左右汇总前一个交易日，所以这封邮件比流入发生晚了近一天，价格可能已经走了一段。",
  flat: `净流入在 ±${yi(TURN_RULES.flat, false)}美元以内的日子算“持平”，不算进连续天数，也不打断。`,
};

export function turnTitle(x: FlowTurn): string {
  const now = w(x.cur.side);
  if (x.kind === "first") return `连续 ${x.prev.n} 天净${w(x.prev.side)}后转为净${now} ${yi(x.flow)}美元`;
  return `连续 ${x.cur.n} 天净${now}（合计 ${yi(x.cur.sum)}美元），之前连续 ${x.prev.n} 天${w(x.prev.side)}`;
}

/** 邮件和命令行的正文（不含标题）。`btc`：那天美东收盘时和现在的 BTC 价格。 */
export function turnLines(x: FlowTurn, h: TurnHistory, opts: { rank?: string; funds?: { name: string; flow: number }[]; sum7?: number; btc?: { atClose: number | null; now: number | null } } = {}): string[] {
  const lines: string[] = [];
  const now = w(x.cur.side);
  const big = x.kind === "first" && x.big ? `，大额（≥ ${yi(TURN_RULES.bigFirst, false)}）` : "";
  lines.push(`${md(x.day)}（美东）净${x.flow >= 0 ? "流入" : "流出"} ${yi(Math.abs(x.flow), false)}美元${big}${opts.rank ? `，在最近 120 个交易日里排${opts.rank}` : ""}。`);
  if (x.kind !== "first") lines.push(`这是转向后连续第 ${x.cur.n} 天净${now}（${md(x.cur.from)}–${md(x.cur.to)}），合计 ${yi(x.cur.sum)}美元。`);
  lines.push(`在这之前：连续 ${x.prev.n} 个交易日净${w(x.prev.side)}（${md(x.prev.from)}–${md(x.prev.to)}），合计 ${yi(x.prev.sum)}美元。`);
  if (opts.funds?.length) lines.push(`分基金：${opts.funds.slice(0, 4).map((f) => `${f.name} ${yi(f.flow)}`).join("，")}`);
  if (opts.sum7 != null) lines.push(`近 7 个交易日合计 ${yi(opts.sum7)}美元。`);
  const b = opts.btc;
  if (b?.atClose && b.now) lines.push(`BTC：那天美股收盘时约 ${Math.round(b.atClose).toLocaleString("en-US")}，现在约 ${Math.round(b.now).toLocaleString("en-US")}（${b.now >= b.atClose ? "+" : "−"}${(Math.abs(b.now / b.atClose - 1) * 100).toFixed(1)}%）。`);
  const kindName = x.kind === "first" ? `连续 ≥ ${TURN_RULES.minPrior} 天${w(x.prev.side)}后第一次${now} ≥ ${yi(TURN_RULES.firstMin, false)}` : `转向后连续 ${x.cur.n} 天${now}、合计 ≥ ${yi(TURN_RULES.confirmSum, false)}`;
  const pc = (v: number | null) => (v == null ? "—" : `${Math.round(v)}%`);
  if (h.cases.length) {
    lines.push("");
    lines.push(`历史上同类（${kindName}）：2024-01 起 ${h.cases.length} 次，约每年 ${h.perYear.toFixed(1)} 次；之后 BTC 7 天上涨 ${pc(h.upPct[0])}、30 天上涨 ${pc(h.upPct[1])}（所有日子 ${pc(h.baseUpPct[0])} / ${pc(h.baseUpPct[1])}）。`);
    const sg = (v: number | null) => (v == null ? "未到" : `${v >= 0 ? "+" : "−"}${(Math.abs(v) * 100).toFixed(1)}%`);
    lines.push("最近几次（数字公布后起算 7 天 / 30 天）：");
    for (const c of h.cases.slice(-5).reverse()) lines.push(`  ${c.day}  ${yi(x.kind === "first" ? c.flow : c.sum)}  →  ${sg(c.after[0])} / ${sg(c.after[1])}`);
  }
  lines.push("");
  lines.push(TURN_FACTS.noEdge);
  lines.push(TURN_FACTS.delay);
  lines.push(TURN_FACTS.flat);
  return lines;
}
