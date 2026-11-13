/**
 * E48（2026-11-13）：ETF 连续流出后转为流入（或反过来）、转向后连续 2 / 3 天同向，之后 BTC 怎样。用户问 8/19 拉升前
 * 是不是先连续流入，要做“流向转变”的邮件提醒；提醒只描述，这里看它能不能多说一句方向。规则在跑之前定好：
 *
 * - 数据：TFTC 的美国现货 BTC ETF 每日净流入（https://www.tftc.io/bitcoin-etf-flows/data.json，2024-01-11 起，
 *   净流入为 0 的节假日去掉）；BTC 价格 = Binance 现货 BTCUSDT 1 小时收盘（JSON [[开盘时刻秒, 收盘], …]）。
 * - 事件：`flowTurnAt`（flows/turns.ts，和邮件同一份）。持平 = |净流入| < 2000 万（FLAT 可改），之前反向 ≥ k 天
 *   （3 / 5），第一天 ≥ 5000 万 / 1 亿；转向后连续 2 / 3 天合计 ≥ 1 亿 / 3 亿。另列“连续同向的第 3 天”作对照。
 * - 起点 = 那个交易日第二天 UTC 12:00（数字公布后，`knownAt`），看之后 1 / 3 / 7 / 14 / 30 天 BTC 涨跌，对所有交易日
 *   同一口径（Welch t）。能在提醒里说方向的条件：|t| ≥ 2，且前后两半方向一致。
 *
 *   node --experimental-strip-types scripts/research-data/e48.ts <tftc data.json> <btc1h.json>   [FLAT=2e7] [LIST=2026-08]
 */
import { readFileSync } from "node:fs";
import { flowTurnAt, knownAt, TURN_RULES, type FlowTurn, type TurnRules } from "../../src/lib/flows/turns.ts";
import type { FlowDay } from "../../src/lib/flows/stats.ts";

const [tftcPath, pxPath] = process.argv.slice(2);
const raw = JSON.parse(readFileSync(tftcPath, "utf8")) as { days: { date: string; netFlowUsd: number }[] };
const days: FlowDay[] = raw.days.filter((x) => Number(x.netFlowUsd) !== 0).map((x) => ({ day: x.date, flow: Number(x.netFlowUsd), aum: null, perEtf: null }));
const px = new Map<number, number>((JSON.parse(readFileSync(pxPath, "utf8")) as [number, number][]).map(([t, c]) => [t + 3600, c]));
const H = [1, 3, 7, 14, 30];
const DAY = 86400;
const fwd = (day: string) => {
  const t0 = knownAt(day);
  const p0 = px.get(t0);
  return p0 ? H.map((h) => (px.has(t0 + h * DAY) ? px.get(t0 + h * DAY)! / p0 - 1 : null)) : null;
};
const mid = days[Math.floor(days.length / 2)].day;
const base = days.map((d) => ({ day: d.day, r: fwd(d.day) })).filter((x) => x.r) as { day: string; r: (number | null)[] }[];
type Row = { day: string; r: (number | null)[]; f: number };
const stat = (rows: { r: (number | null)[] }[], k: number) => {
  const v = rows.map((x) => x.r[k]).filter((x): x is number => x != null);
  const m = v.reduce((a, x) => a + x, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1));
  return { n: v.length, m, up: v.filter((x) => x > 0).length / v.length, sd };
};
const span = (Date.parse(days[days.length - 1].day) - Date.parse(days[0].day)) / 864e5 / 365;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

console.log(`交易日 ${days.length}（${days[0].day} – ${days[days.length - 1].day}），持平 < ${(Number(process.env.FLAT ?? TURN_RULES.flat) / 1e6).toFixed(0)}M，前后两半以 ${mid} 分`);
console.log(`所有日子：${H.map((h, k) => `${h}d ${pct(stat(base, k).m)} 涨${Math.round(stat(base, k).up * 100)}%`).join(" | ")}\n`);

function report(name: string, pick: (i: number) => boolean): Row[] {
  const ev: Row[] = [];
  for (let i = 0; i < days.length; i++) if (pick(i)) {
    const r = fwd(days[i].day);
    if (r) ev.push({ day: days[i].day, r, f: days[i].flow });
  }
  let line = `${name.padEnd(30)} n=${String(ev.length).padStart(3)}（${(ev.length / span).toFixed(1)}/年）`;
  H.forEach((h, k) => {
    const s = stat(ev, k);
    const b = stat(base, k);
    const t = (s.m - b.m) / Math.sqrt(s.sd ** 2 / s.n + b.sd ** 2 / b.n);
    const a = stat(ev.filter((e) => e.day < mid), k);
    const c = stat(ev.filter((e) => e.day >= mid), k);
    line += ` | ${h}d ${pct(s.m).padStart(6)} 涨${Math.round(s.up * 100)}% t${t.toFixed(1).padStart(5)} 半${Math.sign(a.m - b.m) === Math.sign(c.m - b.m) ? "同" : "反"}`;
  });
  console.log(line);
  return ev;
}

const flat = Number(process.env.FLAT ?? TURN_RULES.flat);
const lists: Record<string, Row[]> = {};
for (const side of [1, -1] as const) {
  const w = side > 0 ? "流入" : "流出";
  for (const k of [3, 5])
    for (const X of [5e7, 1e8]) {
      const rules: TurnRules = { ...TURN_RULES, flat, minPrior: k, firstMin: X };
      const name = `转${w}：前≥${k}天反向，首日≥${X / 1e6}M`;
      lists[name] = report(name, (i) => {
        const x: FlowTurn | null = flowTurnAt(days, i, rules);
        return !!x && x.kind === "first" && x.cur.side === side;
      });
    }
  for (const n of [2, 3])
    for (const X of [1e8, 3e8]) {
      const rules: TurnRules = { ...TURN_RULES, flat, confirmSum: X };
      const name = `确认${w}：连${n}天合计≥${X / 1e6}M`;
      lists[name] = report(name, (i) => {
        const x = flowTurnAt(days, i, rules);
        return !!x && x.kind === (n === 2 ? "confirm2" : "confirm3") && x.cur.side === side;
      });
    }
  console.log("");
}

if (process.env.LIST) {
  for (const [k, v] of Object.entries(lists)) {
    const hit = v.filter((e) => e.day.startsWith(process.env.LIST!));
    if (hit.length) console.log(`${k}：${hit.map((e) => `${e.day} ${(e.f / 1e6).toFixed(0)}M → ${e.r.map((x) => (x == null ? "—" : pct(x))).join(" / ")}`).join("；")}`);
  }
}
