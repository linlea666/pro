import type { LiqMapResult, SideFlows } from "./engine.ts";

/**
 * 清算地图页面要的数字（纯函数）：上下天平、关键清算区、2 / 24 小时变化拆解、真实爆仓汇总、一句话。
 * 只描述，不说价格会去哪：清算区会不会“吸引”价格要等研究（E51）做完才能说，页面能说的话都在 `LIQ_FACTS`。
 */

export const VIEW_RULES = {
  /** 天平只看现价上下这么多 */
  bandPct: 5,
  /** 清算区只在现价上下这么多里找 */
  rangePct: 10,
  /** 一片区最多几档 */
  zoneMaxBuckets: 6,
  /** 往两边并档：邻档至少有种子档的这么多 */
  zoneJoin: 0.4,
  /** 每侧最多几片区 */
  zones: 5,
  /** 强度 = 区里平均每档 ÷ 这一侧平均每档：≥ 4 极高、≥ 2 高 */
  strongX: 4,
  highX: 2,
} as const;

export type Strength = "极高" | "高" | "一般";
export type Side = "long" | "short";

export interface LiqZone {
  side: Side;
  lo: number;
  hi: number;
  usd: number;
  /** 离现价最近的一边，%（上方为正） */
  distPct: number;
  /** 区里平均每档是这一侧平均每档的几倍 */
  x: number;
  strength: Strength;
}

export interface SideChange {
  from: number;
  to: number;
  change: number;
  added: number;
  swept: number;
  closed: number;
  expired: number;
}

export interface LiqChange {
  hours: number;
  /** 快照的时刻 */
  since: number;
  long: SideChange;
  short: SideChange;
  /** 这段时间里扫掉最多的一档区间（美元最多的那一片） */
  sweptAt: { side: Side; lo: number; hi: number; usd: number } | null;
}

export interface RealOrder {
  /** 毫秒 */
  t: number;
  side: Side;
  price: number;
  usd: number;
}

export interface RealSummary {
  /** 有采集记录的最早时刻（毫秒），null 表示还没收到过 */
  since: number | null;
  /** 页面选的统计窗口（小时） */
  windowHours: number;
  windows: { hours: number; long: number; short: number; n: number }[];
  /** 窗口里最大的几笔 */
  biggest: RealOrder[];
  /** 每根柱子多长（秒） */
  barSec: number;
  /** 窗口里每 barSec 一格（开始时刻，秒） */
  bars: { t: number; long: number; short: number }[];
}

export interface LadderRow {
  /** 行的下沿 */
  p: number;
  long: number;
  short: number;
}

export interface LiqView {
  coin: string;
  asOf: number;
  price: number;
  step: number;
  headline: string;
  lines: string[];
  balance: { pct: number; shortAbove: number; longBelow: number; ratio: number | null };
  zones: { short: LiqZone[]; long: LiqZone[] };
  ladder: { rowStep: number; rows: LadderRow[] };
  changes: LiqChange[];
  real: RealSummary;
  /** 每小时估算爆掉的 vs 真实爆仓（最近 24 小时，有采集的小时） */
  calib: { hours: number; est: number; real: number; corr: number | null } | null;
  coverage: LiqMapResult["coverage"];
  heat: LiqMapResult["heat"];
  /** 热力图上叠的每小时收盘价 */
  heatPrice: { t: number; c: number }[];
  rules: LiqMapResult["rules"];
  facts: typeof LIQ_FACTS;
}

export const LIQ_FACTS = {
  estimate: "这些金额是按持仓量变化和一组杠杆假设估算出来的“如果价格到这里，大约会有这么多仓位被强平”，不是交易所里真实挂着的单子。",
  oneExchange: "只用 Binance U 本位永续一家的数据，绝对金额会比聚合多家交易所的工具小，看相对大小和变化就够了。",
  noForecast: "清算区会不会“吸引”价格过去、扫完之后会不会反转，还没有做过历史检验（研究 E51 进行中），所以这一页不说价格会去哪。",
  realLower: "真实爆仓来自 Binance 公开推送：每个合约每秒只推最新一笔，所以是下限，实际更多。",
} as const;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** 亿 / 万美元 */
export function usdText(x: number): string {
  const a = Math.abs(x);
  const sign = x < 0 ? "−" : "";
  if (a >= 1e8) return `${sign}${(a / 1e8).toFixed(a >= 1e9 ? 1 : 2)} 亿`;
  if (a >= 1e4) return `${sign}${Math.round(a / 1e4).toLocaleString("en-US")} 万`;
  return `${sign}${Math.round(a).toLocaleString("en-US")}`;
}

export function priceText(p: number): string {
  return p >= 1000 ? Math.round(p).toLocaleString("en-US") : p >= 10 ? p.toFixed(1) : p.toFixed(3);
}

const pctText = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}%`;

/** 一侧的清算区：从最大的档开始往两边并，每侧取前 N 片，按金额从大到小 */
export function zonesOf(buckets: LiqMapResult["buckets"], price: number, step: number, side: Side, rules: { [K in keyof typeof VIEW_RULES]: number } = VIEW_RULES): LiqZone[] {
  const lim = price * (rules.rangePct / 100);
  const rows = buckets
    .filter((b) => (side === "short" ? b.p + step > price && b.p <= price + lim : b.p < price && b.p + step >= price - lim))
    .map((b) => ({ p: b.p, v: side === "short" ? b.short : b.long }))
    .filter((b) => b.v > 0);
  if (!rows.length) return [];
  const byP = new Map(rows.map((r) => [Math.round(r.p / step), r]));
  const avg = sum(rows.map((r) => r.v)) / Math.max(1, Math.round((2 * lim) / step / 2));
  const used = new Set<number>();
  const out: LiqZone[] = [];
  for (const seed of [...rows].sort((a, b) => b.v - a.v)) {
    const k0 = Math.round(seed.p / step);
    if (used.has(k0)) continue;
    let lo = k0;
    let hi = k0;
    const ok = (k: number) => !used.has(k) && (byP.get(k)?.v ?? 0) >= seed.v * rules.zoneJoin;
    while (hi - lo + 1 < rules.zoneMaxBuckets) {
      const up = ok(hi + 1) ? byP.get(hi + 1)!.v : -1;
      const dn = ok(lo - 1) ? byP.get(lo - 1)!.v : -1;
      if (up < 0 && dn < 0) break;
      if (up >= dn) hi++;
      else lo--;
    }
    let usd = 0;
    for (let k = lo; k <= hi; k++) {
      used.add(k);
      usd += byP.get(k)?.v ?? 0;
    }
    const pLo = lo * step;
    const pHi = (hi + 1) * step;
    const edge = side === "short" ? Math.max(pLo, price) : Math.min(pHi, price);
    const x = avg > 0 ? usd / (hi - lo + 1) / avg : 0;
    out.push({
      side,
      lo: pLo,
      hi: pHi,
      usd,
      distPct: ((edge - price) / price) * 100,
      x,
      strength: x >= rules.strongX ? "极高" : x >= rules.highX ? "高" : "一般",
    });
    if (out.length >= rules.zones) break;
  }
  return out;
}

/** 价格梯：现价上下 pct% 合并成不超过 maxRows 行 */
export function ladderOf(buckets: LiqMapResult["buckets"], price: number, step: number, pct: number, maxRows = 48): { rowStep: number; rows: LadderRow[] } {
  const span = price * (pct / 100) * 2;
  const mult = Math.max(1, Math.ceil(span / step / maxRows));
  const rowStep = step * mult;
  const top = Math.ceil((price * (1 + pct / 100)) / rowStep) * rowStep;
  const bottom = Math.floor((price * (1 - pct / 100)) / rowStep) * rowStep;
  const rows = new Map<number, LadderRow>();
  for (let p = bottom; p < top - 1e-9; p += rowStep) rows.set(Math.round(p / rowStep), { p: Math.round(p / rowStep) * rowStep, long: 0, short: 0 });
  for (const b of buckets) {
    const r = rows.get(Math.floor(b.p / rowStep + 1e-9));
    if (!r) continue;
    r.long += b.long;
    r.short += b.short;
  }
  return { rowStep, rows: [...rows.values()].sort((a, b) => b.p - a.p) };
}

function sideChange(from: { total: number; flows: SideFlows }, to: { total: number; flows: SideFlows }): SideChange {
  return {
    from: from.total,
    to: to.total,
    change: to.total - from.total,
    added: to.flows.added - from.flows.added,
    swept: to.flows.swept - from.flows.swept,
    closed: to.flows.closed - from.flows.closed,
    expired: to.flows.expired - from.flows.expired,
  };
}

/** 被扫掉最多的一片（合并相邻档，最多 zoneMaxBuckets 档） */
export function sweptZone(rows: LiqMapResult["sweptByBucket"], step: number): LiqChange["sweptAt"] {
  let best: LiqChange["sweptAt"] = null;
  if (!rows.length) return null;
  const minP = rows[0].p;
  const maxP = rows[rows.length - 1].p;
  for (const s of ["long", "short"] as const) {
    // 把“现价”放到所有档的另一边，所有档都算在这一侧
    const ref = s === "short" ? Math.max(step, minP - step) : maxP + 2 * step;
    const zs = zonesOf(rows, ref, step, s, { ...VIEW_RULES, rangePct: 1e6, zones: 1 });
    const z = zs[0];
    if (z && (!best || z.usd > best.usd)) best = { side: s, lo: z.lo, hi: z.hi, usd: z.usd };
  }
  return best;
}

/** 真实爆仓的柱子：24 小时以内每小时一根，7 天每 6 小时一根，更长每天一根 */
export function realBarSec(windowHours: number): number {
  return windowHours <= 24 ? 3600 : windowHours <= 168 ? 6 * 3600 : 86400;
}

export function realSummary(orders: RealOrder[], nowMs: number, since: number | null, windowHours = 24): RealSummary {
  const hoursList = [...new Set([1, 4, 24, windowHours])].sort((a, b) => a - b);
  const windows = hoursList.map((h) => {
    const xs = orders.filter((o) => o.t > nowMs - h * 3600_000);
    return { hours: h, long: sum(xs.filter((o) => o.side === "long").map((o) => o.usd)), short: sum(xs.filter((o) => o.side === "short").map((o) => o.usd)), n: xs.length };
  });
  const inWin = orders.filter((o) => o.t > nowMs - windowHours * 3600_000);
  const barSec = realBarSec(windowHours);
  const count = Math.round((windowHours * 3600) / barSec);
  const b0 = Math.floor(nowMs / 1000 / barSec) * barSec;
  const bars = Array.from({ length: count }, (_, i) => ({ t: b0 - (count - 1 - i) * barSec, long: 0, short: 0 }));
  for (const o of inWin) {
    const k = count - 1 - (b0 - Math.floor(o.t / 1000 / barSec) * barSec) / barSec;
    if (k >= 0 && k < count) bars[k][o.side] += o.usd;
  }
  return { since, windowHours, windows, biggest: [...inWin].sort((a, b) => b.usd - a.usd).slice(0, 5), barSec, bars };
}

/** 最近 24 小时每小时的真实爆仓（估算对真实用） */
function hourlyReal(orders: RealOrder[], nowMs: number) {
  const h0 = Math.floor(nowMs / 3600_000) * 3600;
  const out = Array.from({ length: 24 }, (_, i) => ({ t: h0 - (23 - i) * 3600, usd: 0 }));
  for (const o of orders) {
    const k = 23 - (h0 - Math.floor(o.t / 3600_000) * 3600) / 3600;
    if (k >= 0 && k < 24) out[k].usd += o.usd;
  }
  return out;
}

function corr(a: number[], b: number[]): number | null {
  if (a.length < 6) return null;
  const ma = sum(a) / a.length;
  const mb = sum(b) / b.length;
  let n = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    n += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? n / Math.sqrt(da * db) : null;
}

export interface BuildInput {
  map: LiqMapResult;
  /** 2 小时前、24 小时前的快照（engine 的 snaps，按 hours 对上） */
  changeHours: number[];
  sweptHours: number;
  orders: RealOrder[];
  ordersSince: number | null;
  nowMs: number;
  ladderPct: number;
  heatPrice: { t: number; c: number }[];
  /** 统计窗口（小时）：只算这段时间里新开的仓位，真实爆仓也看这段 */
  windowHours?: number;
}

export function buildLiqView(inp: BuildInput): LiqView {
  const { map } = inp;
  const price = map.price;
  const step = map.step;
  const band = price * (VIEW_RULES.bandPct / 100);
  const shortAbove = sum(map.buckets.filter((b) => b.p + step > price && b.p <= price + band).map((b) => b.short));
  const longBelow = sum(map.buckets.filter((b) => b.p < price && b.p + step >= price - band).map((b) => b.long));
  const zones = { short: zonesOf(map.buckets, price, step, "short"), long: zonesOf(map.buckets, price, step, "long") };

  const changes: LiqChange[] = [];
  for (const h of inp.changeHours) {
    const s = map.snaps.find((x) => Math.abs(x.t - (map.asOf - h * 3600)) <= 600);
    if (!s) continue;
    changes.push({
      hours: h,
      since: s.t,
      long: sideChange({ total: s.total.long, flows: s.flows.long }, { total: map.total.long, flows: map.flows.long }),
      short: sideChange({ total: s.total.short, flows: s.flows.short }, { total: map.total.short, flows: map.flows.short }),
      sweptAt: h === inp.sweptHours ? sweptZone(map.sweptByBucket, step) : null,
    });
  }

  const real = realSummary(inp.orders, inp.nowMs, inp.ordersSince, inp.windowHours ?? 24);
  // 估算对真实：只比有采集的小时
  let calib: LiqView["calib"] = null;
  if (inp.ordersSince != null) {
    const est = new Map<number, number>();
    for (const s of map.sweeps) {
      const h = Math.floor(s.t / 3600) * 3600;
      est.set(h, (est.get(h) ?? 0) + s.long + s.short);
    }
    const hours = hourlyReal(inp.orders, inp.nowMs).filter((h) => h.t * 1000 >= inp.ordersSince! && h.t + 3600 <= map.asOf);
    if (hours.length) {
      const e = hours.map((h) => est.get(h.t) ?? 0);
      const r = hours.map((h) => h.usd);
      calib = { hours: hours.length, est: sum(e), real: sum(r), corr: corr(e, r) };
    }
  }

  const lines: string[] = [];
  const zs = zones.short[0] ? [...zones.short].sort((a, b) => b.usd - a.usd)[0] : null;
  const zl = zones.long[0] ? [...zones.long].sort((a, b) => b.usd - a.usd)[0] : null;
  const zoneText = (z: LiqZone, who: string) => `${who}最大的一片在 ${priceText(z.lo)}–${priceText(z.hi)}（约 ${usdText(z.usd)}美元，${z.side === "short" ? "在现价上方" : "在现价下方"} ${pctText(z.distPct)}，强度${z.strength}）`;
  if (zs) lines.push(`上方空头清算${zoneText(zs, "")}。`);
  if (zl) lines.push(`下方多头清算${zoneText(zl, "")}。`);
  const ratio = longBelow > 0 ? shortAbove / longBelow : null;
  if (ratio != null && shortAbove > 0) {
    const more = ratio >= 1 ? `上方空头清算是下方多头清算的 ${ratio.toFixed(2)} 倍` : `下方多头清算是上方空头清算的 ${(1 / ratio).toFixed(2)} 倍`;
    lines.push(`现价上下 ${VIEW_RULES.bandPct}% 内：上方空头 ${usdText(shortAbove)}，下方多头 ${usdText(longBelow)}，${more}。`);
  }
  const c2 = changes.find((c) => c.hours === inp.sweptHours);
  if (c2) {
    const part = (name: string, c: SideChange) => {
      const why = [c.added > 0 ? `新开仓 +${usdText(c.added)}` : "", c.swept > 0 ? `被价格扫掉 −${usdText(c.swept)}` : "", c.closed > 0 ? `平仓 −${usdText(c.closed)}` : ""].filter(Boolean).join("，");
      return `${name}${c.change >= 0 ? "多了" : "少了"} ${usdText(Math.abs(c.change))}${why ? `（${why}）` : ""}`;
    };
    let t = `过去 ${c2.hours} 小时：${part("空头清算", c2.short)}；${part("多头清算", c2.long)}。`;
    if (c2.sweptAt && c2.sweptAt.usd > 0) t += `扫掉最多的是 ${priceText(c2.sweptAt.lo)}–${priceText(c2.sweptAt.hi)} 那一片的${c2.sweptAt.side === "short" ? "空头" : "多头"}（约 ${usdText(c2.sweptAt.usd)}）。`;
    lines.push(t);
  }
  const headline = zs && zl
    ? `上方 ${priceText(zs.lo)}–${priceText(zs.hi)} 堆着最多空头清算（${pctText(zs.distPct)}），下方 ${priceText(zl.lo)}–${priceText(zl.hi)} 堆着最多多头清算（${pctText(zl.distPct)}）`
    : zs
      ? `上方 ${priceText(zs.lo)}–${priceText(zs.hi)} 堆着最多空头清算（${pctText(zs.distPct)}），下方附近没有明显的多头清算区`
      : zl
        ? `下方 ${priceText(zl.lo)}–${priceText(zl.hi)} 堆着最多多头清算（${pctText(zl.distPct)}），上方附近没有明显的空头清算区`
        : "现价附近还没有估算出清算区（持仓量数据还在积累）";

  return {
    coin: map.coin,
    asOf: map.asOf,
    price,
    step,
    headline,
    lines,
    balance: { pct: VIEW_RULES.bandPct, shortAbove, longBelow, ratio },
    zones,
    ladder: ladderOf(map.buckets, price, step, inp.ladderPct),
    changes,
    real,
    calib,
    coverage: map.coverage,
    heat: map.heat,
    heatPrice: inp.heatPrice,
    rules: map.rules,
    facts: LIQ_FACTS,
  };
}
