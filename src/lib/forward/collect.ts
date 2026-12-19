import type { Candle, Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import type { WatchView } from "../watch.ts";
import type { TrendPlan } from "../trendplan.ts";
import type { PaView } from "../pa.ts";
import type { ChanSimPage } from "../chansim.ts";
import { againstBig } from "../ta/bigtrend.ts";
import { stopBeyond } from "../ta/watch.ts";

/**
 * 前瞻记录（2026-12-20）：把页面各处在收盘时给出的交易信号整理成统一的记录，写进只追加的 `fwd_signals`。
 * 这里只做“页面当时说了什么”的搬运（纯函数），不加规则；结算在 settle.ts。
 * 每条记录：规则、币、结算用的周期、方向、决策时刻（那根 K 线的收盘，秒）、入场参考、止损（没有为 null）、
 * 当时这个周期的 ATR（没有止损时 1R = 1 倍 ATR）、仓位（逆日线 / 逆大周期半仓 = 0.5）。
 * `since`：只收决策时刻不早于它的信号（每轮往回看一点，错过一轮也能补上；补上的算“补记”）。
 */

export interface FwdRecord {
  rule: string;
  coin: string;
  tf: Timeframe;
  dir: 1 | -1;
  /** 决策时刻：那根 K 线的收盘（Unix 秒） */
  t: number;
  entry: number;
  stop: number | null;
  atr: number;
  size: number;
  detail?: Record<string, unknown>;
}

/** 规则名（报告和命令行用）。前缀相同的归一组：sig.4h.xxx、flip.1h.keltner:up 等按前缀显示。 */
export const RULE_NAMES: Record<string, string> = {
  "watch.turn": "盯盘 · 15 分钟转强 / 转弱（页面的入场）",
  "watch.touch": "盯盘 · 碰到关键位就接（对照）",
  impulse: "放量冲击 · 顺着方向（只描述，对照）",
  "plan4h.breakout": "交易计划 4 小时 · 突破跟随",
  "plan4h.pullback": "交易计划 4 小时 · 顺势回调（进区就入场）",
  "plan4h.pullback_confirm": "交易计划 4 小时 · 顺势回调（等收盘确认）",
  "plan4h.reversal": "交易计划 4 小时 · 逆势反转",
  "plan4h.near": "交易计划 4 小时 · 同一批入场用近止损",
  "plan4h.defend": "交易计划 4 小时 · 守位做法（远止损）",
  "plan4h.defend.near": "交易计划 4 小时 · 守位做法（近止损）",
  "plan1d.breakout": "交易计划 日线 · 突破跟随",
  "plan1d.pullback": "交易计划 日线 · 顺势回调（进区就入场）",
  "plan1d.pullback_confirm": "交易计划 日线 · 顺势回调（等收盘确认）",
  "plan1d.near": "交易计划 日线 · 同一批入场用近止损",
  "plan1d.reversal": "交易计划 日线 · 逆势反转",
  "chan.short": "缠论模拟 · 短线单",
  "chan.trend": "缠论模拟 · 趋势单",
  "chan.lead": "缠论模拟 · 线索（1 小时一类点）",
};

const step = (tf: Timeframe) => TF_SECONDS[tf];
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** 实时盯盘：已转强 / 已转弱（C，页面的入场）和刚碰到关键位（A，“碰到就接”的对照）；放量冲击。 */
export function fromWatch(v: WatchView, since: number): FwdRecord[] {
  const out: FwdRecord[] = [];
  for (const s of [v.long, v.short]) {
    const e = s.event;
    if (!e || !(v.atr1h > 0)) continue;
    const half = againstBig(v.big, s.dir) ? 0.5 : 1;
    if (e.turn && e.turn.t + 900 >= since) {
      out.push({
        rule: "watch.turn", coin: v.coin, tf: "15m", dir: s.dir, t: e.turn.t + 900, entry: e.turn.entry, stop: r6(e.turn.stop), atr: v.atr1h, size: half,
        detail: { attempt: e.attempt, level: s.level?.price ?? null, levelKind: s.level?.kind ?? null, event: e.startT, against: half < 1 },
      });
    }
    // A：在关键位直接接，入场 = 关键位，止损 = 关键位外 p80 扫损缓冲（同 E19 研究）
    if (s.level && e.startT + 900 >= since && e.startT === e.newExtremes[0]?.t) {
      out.push({
        rule: "watch.touch", coin: v.coin, tf: "15m", dir: s.dir, t: e.startT + 900, entry: s.level.price, stop: r6(stopBeyond(s.level.price, s.dir, v.buf, v.atr1h)), atr: v.atr1h, size: 1,
        detail: { levelKind: s.level.kind, fillDuring: true },
      });
    }
  }
  const x = v.impulse;
  if (x && x.t + 3600 >= since && x.moveAtr > 0) {
    // 冲击前的 1 小时 ATR：涨跌幅 ÷ 是 ATR 的几倍
    const atr = (x.entry * Math.abs(x.movePct)) / 100 / x.moveAtr;
    out.push({ rule: "impulse", coin: v.coin, tf: "1h", dir: x.dir, t: x.t + 3600, entry: x.entry, stop: null, atr, size: 1, detail: { moveAtr: x.moveAtr, volX: x.volX } });
  }
  return out;
}

/** 交易计划（4 小时节奏或日线节奏）：已触发的计划、同一批的近止损、守位做法。 */
export function fromPlan(p: TrendPlan, since: number): FwdRecord[] {
  const out: FwdRecord[] = [];
  const pre = p.framework === "1d" ? "plan1d" : "plan4h";
  const s0 = step(p.tf);
  for (const s of [p.long, p.short]) {
    const dir = s.side === "long" ? 1 : -1;
    if (s.status === "active" && s.kind && s.entry != null && s.entryT != null && s.invalidation && s.entryT + s0 >= since) {
      const base = { coin: p.coin, tf: p.tf, dir, t: s.entryT + s0, entry: s.entry, atr: p.atr, size: s.size === "half" ? 0.5 : 1 } as const;
      const detail = { alignment: s.alignment, warnings: s.warnings.length };
      out.push({ ...base, rule: `${pre}.${s.kind}`, stop: s.invalidation.stop, detail });
      if (s.near) out.push({ ...base, rule: `${pre}.near`, stop: s.near.stop, detail: { ...detail, kind: s.kind } });
    }
    const d = s.defend;
    if (d && d.entryT + s0 >= since) {
      const base = { coin: p.coin, tf: p.tf, dir, t: d.entryT + s0, entry: d.entry, atr: p.atr, size: d.size === "half" ? 0.5 : 1 } as const;
      const detail = { shape: d.shape, levelKind: d.levelKind, level: d.level, alignment: d.alignment, checks: d.checks };
      out.push({ ...base, rule: `${pre}.defend`, stop: d.far.stop, detail });
      if (d.near) out.push({ ...base, rule: `${pre}.defend.near`, stop: d.near.stop, detail });
    }
  }
  return out;
}

/** 裸 K：图上已确认入场、风险在 0.3–8 倍 ATR 的形态（不管在不在关键位；位置和顺逆记在 detail，报告可再分）。 */
export function fromPa(v: PaView, since: number): FwdRecord[] {
  const out: FwdRecord[] = [];
  const s0 = step(v.pf);
  for (const x of v.recent) {
    if (x.eT == null || x.entry == null || !x.ok || x.eT + s0 < since) continue;
    out.push({
      rule: `pa.${v.pf}.${x.kind}`, coin: v.coin, tf: v.pf, dir: x.dir, t: x.eT + s0, entry: x.entry, stop: x.stop, atr: v.atr, size: 1,
      detail: { loc: x.loc, trend: x.trend, textbook: x.loc === "key" && x.trend === "with" },
    });
  }
  return out;
}

/** 缠论模拟（BTC / ETH）：三套规则模拟里开的单，按买卖点第一次出现那根收盘记（入场在下一根开盘）。 */
export function fromChan(page: ChanSimPage, since: number): FwdRecord[] {
  const out: FwdRecord[] = [];
  for (const p of page.products) {
    for (const x of p.trades) {
      if (x.seenT < since) continue;
      // ATR 用不到（有止损），记止损距离，保证 atr > 0
      out.push({
        rule: `chan.${p.product.id}`, coin: page.coin, tf: p.product.tf, dir: x.side, t: x.seenT, entry: x.entry, stop: x.stop, atr: Math.abs(x.entry - x.stop), size: 1,
        detail: { type: x.type, point: x.pointPrice, seen: x.seenPrice, entryT: x.entryT },
      });
    }
  }
  return out;
}

/** 信号注册表和指标翻转：最后一根已收盘 K 线上出现的（固定持有期结算，1R = 1 倍 ATR）。 */
export function fromSignals(
  coin: string, tf: Timeframe, c: Candle[], atr: number[],
  events: { key: string; side: "bull" | "bear"; idx: number[] }[],
  flips: { id: string; up: number[]; down: number[] }[],
  since: number,
): FwdRecord[] {
  const out: FwdRecord[] = [];
  const s0 = step(tf);
  const n = c.length - 1;
  if (n < 1 || !(atr[n] > 0) || c[n].t + s0 < since) return out;
  const at = (idx: number[]) => idx.length > 0 && idx[idx.length - 1] === n;
  const base = { coin, tf, t: c[n].t + s0, entry: c[n].c, stop: null, atr: atr[n], size: 1 };
  for (const e of events) if (at(e.idx)) out.push({ ...base, rule: `sig.${tf}.${e.key}`, dir: e.side === "bull" ? 1 : -1 });
  for (const f of flips) {
    if (at(f.up)) out.push({ ...base, rule: `flip.${tf}.${f.id}:up`, dir: 1 });
    if (at(f.down)) out.push({ ...base, rule: `flip.${tf}.${f.id}:down`, dir: -1 });
  }
  return out;
}

/**
 * E10 价格锚定的实时版：最后一根收盘时，最近 20 根涨跌落在本币之前全部 20 根涨跌的最低 / 最高 20%（只用当时之前的数据，
 * 研究版用了全部历史的分位，这里不偷看）。同研究一样只在每 `cool` 根一格的时点上看（按开盘时刻对齐，所以每 `cool` 根最多一次）。
 * 大跌之后继续做空 / 大涨之后继续做多。
 */
export function anchorAt(c: Candle[], cool: number, N = 20, minHistory = 200): { dir: 1 | -1; move: number } | null {
  const n = c.length - 1;
  if (n < N + minHistory) return null;
  const sec = c[n].t - c[n - 1].t;
  if (!(sec > 0) || Math.round(c[n].t / sec) % cool !== 0) return null;
  const past: number[] = [];
  for (let i = N; i < n; i++) past.push((c[i].c - c[i - N].c) / c[i - N].c);
  past.sort((x, y) => x - y);
  const move = (c[n].c - c[n - N].c) / c[n - N].c;
  const lo = past[Math.floor(past.length * 0.2)], hi = past[Math.floor(past.length * 0.8)];
  return move <= lo ? { dir: -1, move } : move >= hi ? { dir: 1, move } : null;
}

export function fromAnchor(coin: string, tf: Timeframe, c: Candle[], atr: number[], cool: number, since: number): FwdRecord[] {
  const n = c.length - 1;
  if (n < 1 || !(atr[n] > 0) || c[n].t + step(tf) < since) return [];
  const a = anchorAt(c, cool);
  if (!a) return [];
  return [{
    rule: `anchor.${tf}.${a.dir > 0 ? "rally" : "drop"}`, coin, tf, dir: a.dir, t: c[n].t + step(tf), entry: c[n].c, stop: null, atr: atr[n], size: 1,
    detail: { move20: Math.round(a.move * 10000) / 100 },
  }];
}

/** 红绿灯：灯色变成绿 / 红的那根收盘（只在变色时记；`prev` = 上一轮记下的灯色，没有时只记下、不出记录）。 */
export function fromLight(coin: string, tf: Timeframe, light: string, prev: string | undefined, t: number, entry: number, atr: number): FwdRecord[] {
  if (prev == null || prev === light || (light !== "green" && light !== "red") || !(atr > 0)) return [];
  return [{ rule: `light.${tf}.${light}`, coin, tf, dir: light === "green" ? 1 : -1, t, entry, stop: null, atr, size: 1, detail: { from: prev } }];
}

/** 页面上的分组 */
export const RULE_GROUPS = ["盯盘", "交易计划", "裸 K", "缠论模拟", "价格锚定", "红绿灯", "信号与指标"] as const;
export type RuleGroup = (typeof RULE_GROUPS)[number];

export function groupOf(rule: string): RuleGroup {
  if (rule.startsWith("watch.") || rule === "impulse") return "盯盘";
  if (rule.startsWith("plan")) return "交易计划";
  if (rule.startsWith("pa.")) return "裸 K";
  if (rule.startsWith("chan.")) return "缠论模拟";
  if (rule.startsWith("anchor.")) return "价格锚定";
  if (rule.startsWith("light.")) return "红绿灯";
  return "信号与指标";
}

/** 重点看的几条：回测里有线索的，和它们的对照 */
export const FOCUS_RULES: { rule: string; why: string }[] = [
  { rule: "watch.turn", why: "盯盘的入场。E19：比“碰到就接”好 0.57R，但本身对随机约 0" },
  { rule: "watch.touch", why: "对照：碰到关键位就接。E19 和 1000U 模拟里每年都亏" },
  { rule: "flip.4h.keltner:up", why: "研究报告里唯一“有优势”的指标翻转（肯特纳通道）（+0.42R），但近两年约 0" },
  { rule: "anchor.1d.drop", why: "研究报告“有优势”（大跌后继续做空），但只在熊市赚钱" },
  { rule: "chan.lead", why: "缠论线索单：回测 BTC 好、ETH 差，候选未达标" },
];
