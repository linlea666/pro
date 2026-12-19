/**
 * E52：缠论买卖点按“确认时刻”入场，单级别和多级别联动（区间套）的组合回测。规则在跑之前定好（2026-12-19 登记）：
 *
 * - 缠论用页面同一份 `computeChan`（src/lib/ta/chan.ts，不改它）。每根 K 线收盘后，用截至这根的最近 W（600，和页面 DISPLAY_BARS 一样）根已收盘 K 线
 *   重算一次，新出现的买卖点（类型 + 端点那根 K 线，端点在最近 FRESH 根内）记为“这一根看到”，下一根开盘入场。
 *   端点之后挪走的点会以新端点再出现一次，算新信号（和页面上看到的一样）。
 * - 周期 TF：5m（BTC / ETH，e52-fetch.ts）、15m / 1h（e31-fetch.ts）、4h（e30-fetch.ts），只跑 BTC / ETH（用户 2026-12-19 定）。
 *   大级别：5m → 1h、15m → 1h、1h → 4h、4h → 1d，只用已收盘的大级别 K 线。
 * - 行 = 买卖点类别（1 / 2 / 3 类，A = 全部）× 大级别过滤 × 离场：
 *   过滤 F0 不过滤；F1 大级别收盘在最近中枢之上（做多）/ 之下（做空）；F2 大级别最近一个已出现的买卖点同向（买 / 卖）。
 *   离场 X2 固定 2R 止盈、最长 120 根；XC 3 倍 ATR 吊灯、最长 240 根；XO 同级别出现第一个反向买卖点后下一根开盘离场、最长 240 根。
 * - 止损：端点价外 0.8 倍 ATR（扫损缓冲 p80 的默认值 DEFAULT_PROBE["80"]），风险须在 0.3–8 倍 ATR。同一根先算止损，跳空按开盘价。
 * - 成本来回 0.15% + 资金费率。R = 入场到止损。一个币一行同时只持一笔。
 * - 对照：每笔 20 个随机入场（同币、同周期、2020 年起任一根开盘、同方向、同 ATR 倍数止损、同离场规则）。
 * - 切分：2020-01-01 起；样本外 = 2025-12-19 之后，样本内再分前后两半。
 * - 判定（同 engine.ts 的 judge）：BTC+ETH 全部对随机 ≥ +0.1R、BH 校正（全部行一起）q < 0.05、BTC / ETH / 前后两半 / 样本外同号。
 * - 另外：确认延迟（端点到看到相隔几根、看到时离端点几倍 ATR）、重画比例（看到后 100 根内消失）；
 *   两个事先定好的“产品”做 1000U、每笔风险 1% 的滚动 7 / 30 天模拟：短线单 = 15m A F2 X2，趋势单 = 4h A F2 XC。
 *
 *   node --experimental-strip-types scripts/research-data/e52.ts <dataDir> [--tfs 5m,15m,1h,4h] [--coins BTC,ETH]
 */
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { computeChan } from "../../src/lib/ta/chan.ts";
import type { Candle } from "../../src/lib/types.ts";

const dir = process.argv[2];
const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const TFS = (arg("--tfs") ?? "5m,15m,1h,4h").split(",");
const COINS = arg("--coins")?.split(",") ?? ["BTC", "ETH"];
const W = 600, FRESH = 40, BUF = 0.8, NRAND = 20, COST = 0.0015;
const START = Date.UTC(2020, 0, 1) / 1000;
const OOS = Date.UTC(2025, 11, 19) / 1000;
const MID = START + (OOS - START) / 2;
const STEP: Record<string, number> = { "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
const HIGHER: Record<string, string> = { "5m": "1h", "15m": "1h", "1h": "4h", "4h": "1d" };

type Bar = Candle & { atr: number };
type Sight = { k: number; gi: number; side: 1 | -1; cls: string; price: number };
type Run = { b: Bar[]; sights: Sight[]; byK: Map<number, Sight[]>; zg: Float64Array; zd: Float64Array; lastSide: Int8Array; repaint: { n: number; gone: number; delay: number[]; dist: number[] }[] };

const cache = new Map<string, number[][] | null>();
function rows(coin: string, tf: string): number[][] | null {
  const key = coin + tf;
  if (cache.has(key)) return cache.get(key)!;
  const src = tf === "5m" ? "e52" : tf === "15m" || tf === "1h" ? "e31" : "e30";
  const p = `${dir}/${src}/${coin}.json`;
  if (!existsSync(p)) return null;
  const j = JSON.parse(readFileSync(p, "utf8"));
  const r = ({ "5m": j.m5, "15m": j.m15, "1h": j.h1, "4h": j.h4, "1d": j.d1 } as Record<string, number[][]>)[tf] ?? null;
  cache.set(key, r);
  return r;
}
function bars(r: number[][]): Bar[] {
  const b: Bar[] = r.map((x) => ({ t: x[0], o: x[1], h: x[2], l: x[3], c: x[4], v: x[5], atr: NaN }));
  let atr = NaN, sum = 0;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= 14) {
      sum += tr;
      if (i === 14) atr = sum / 14;
    } else atr = (atr * 13 + tr) / 14;
    b[i].atr = atr;
  }
  return b;
}

/** 滑动窗口逐根重算缠论，记下每个买卖点第一次出现的那根 */
function runChan(b: Bar[], tf: string): Run {
  const n = b.length;
  const zg = new Float64Array(n).fill(NaN), zd = new Float64Array(n).fill(NaN), lastSide = new Int8Array(n);
  const sights: Sight[] = [];
  const byK = new Map<number, Sight[]>();
  const seen = new Map<string, { k: number; last: number; cls: string }>();
  const from = Math.max(W - 1, b.findIndex((x) => x.t >= START - W * STEP[tf]));
  let side: 1 | -1 | 0 = 0;
  for (let k = from; k < n; k++) {
    const off = k - W + 1;
    const res = computeChan(b.slice(off, k + 1));
    const z = res.zhongshus.at(-1);
    if (z) (zg[k] = z.zg), (zd[k] = z.zd);
    for (const p of res.points) {
      const gi = off + p.i;
      if (gi < k - 200) continue;
      const key = p.type + "|" + gi;
      const s = seen.get(key);
      if (s) {
        s.last = k;
        continue;
      }
      if (gi < k - FRESH) continue;
      seen.set(key, { k, last: k, cls: p.type[0] });
      const sg: Sight = { k, gi, side: p.type.endsWith("买") ? 1 : -1, cls: p.type[0], price: p.price };
      sights.push(sg);
      if (!byK.has(k)) byK.set(k, []);
      byK.get(k)!.push(sg);
      side = sg.side;
    }
    lastSide[k] = side;
  }
  // 重画：看到后 100 根内（窗口里还能看到端点）就不再出现
  const rp = ["1", "2", "3"].map(() => ({ n: 0, gone: 0, delay: [] as number[], dist: [] as number[] }));
  for (const sg of sights) {
    if (sg.k + 100 >= n || b[sg.k].t < START) continue;
    const s = seen.get((sg.side === 1 ? sg.cls + "买" : sg.cls + "卖") + "|" + sg.gi)!;
    const r = rp[Number(sg.cls) - 1];
    r.n++;
    if (s.last < sg.k + 100) r.gone++;
    r.delay.push(sg.k - sg.gi);
    r.dist.push((sg.side * (b[sg.k].c - sg.price)) / b[sg.k].atr);
  }
  return { b, sights, byK, zg, zd, lastSide, repaint: rp };
}

type Trade = { coin: string; tf: string; row: string; ei: number; xi: number; t: number; tx: number; dir: 1 | -1; riskAtr: number; r: number; rand: number };

function settle(b: Bar[], fund: Map<number, number>, byK: Map<number, Sight[]>, step: number, ei: number, d: 1 | -1, stop0: number, exit: string) {
  const entry = b[ei].o, risk = Math.abs(entry - stop0), a = b[ei - 1].atr;
  const tgt = entry + d * 2 * risk;
  let stop = stop0, ext = entry, xi = -1, px = NaN;
  const maxI = Math.min(b.length - 1, ei + (exit === "X2" ? 119 : 239));
  for (let k = ei; k <= maxI; k++) {
    const x = b[k];
    if (d === 1 ? x.l <= stop : x.h >= stop) {
      (xi = k), (px = d === 1 ? Math.min(stop, k === ei ? Math.min(entry, x.o) : x.o) : Math.max(stop, k === ei ? Math.max(entry, x.o) : x.o));
      break;
    }
    if (exit === "X2" && (d === 1 ? x.h >= tgt : x.l <= tgt)) {
      (xi = k), (px = d === 1 ? Math.max(tgt, k === ei ? tgt : x.o) : Math.min(tgt, k === ei ? tgt : x.o));
      break;
    }
    if (exit === "XC") {
      ext = d === 1 ? Math.max(ext, x.h) : Math.min(ext, x.l);
      stop = d === 1 ? Math.max(stop, ext - 3 * a) : Math.min(stop, ext + 3 * a);
    }
    if (exit === "XO" && k + 1 < b.length && byK.get(k)?.some((s) => s.side === -d)) {
      (xi = k + 1), (px = b[k + 1].o);
      break;
    }
  }
  if (xi < 0) (xi = maxI), (px = b[maxI].c);
  let f = 0;
  for (let k = ei; k <= xi; k++) f += fund.get(Math.floor(b[k].t / step) * step) ?? 0;
  const pct = (d * (px - entry)) / entry - COST - d * f;
  return { xi, r: (pct * entry) / risk };
}

let seed = 52;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

const all: Trade[] = [];
const rep: Record<string, { n: number; gone: number; delay: number[]; dist: number[] }[]> = {};
const t0 = Date.now();
const fundOf = (coin: string, step: number) => {
  const fund = new Map<number, number>();
  const r = rows(coin, "4h") && JSON.parse(readFileSync(`${dir}/e30/${coin}.json`, "utf8")).funding;
  for (const [t, f] of (r ?? []) as number[][]) {
    const k = Math.floor(t / step) * step;
    fund.set(k, (fund.get(k) ?? 0) + f);
  }
  return fund;
};
const runs = new Map<string, Run>();
const getRun = (coin: string, tf: string) => {
  const key = coin + tf;
  if (!runs.has(key)) {
    const r = rows(coin, tf);
    if (!r) return null;
    runs.set(key, runChan(bars(r), tf));
  }
  return runs.get(key)!;
};
const CLS = ["1", "2", "3", "A"], FIL = ["F0", "F1", "F2"], EXI = ["X2", "XC", "XO"];
for (const coin of COINS) {
  for (const tf of TFS) {
    const lo = getRun(coin, tf);
    if (!lo) continue;
    const hi = getRun(coin, HIGHER[tf]);
    if (!hi) continue;
    const { b, sights, byK } = lo;
    const step = STEP[tf], hstep = STEP[HIGHER[tf]];
    const fund = fundOf(coin, step);
    // 大级别：第 k 根收盘时最近一根已收盘的大级别 K 线
    const hIdx = new Int32Array(b.length).fill(-1);
    for (let k = 0, j = -1; k < b.length; k++) {
      while (j + 1 < hi.b.length && hi.b[j + 1].t + hstep <= b[k].t + step) j++;
      hIdx[k] = j;
    }
    if (coin === "BTC" || coin === "ETH") {
      rep[coin + tf] = lo.repaint;
      // 用户的例子：ETH 12/5 低点 1242.66 那个 1买
      if (coin === "ETH")
        for (const s of sights)
          if (b[s.gi].t >= Date.UTC(2026, 11, 4) / 1000 && b[s.gi].t < Date.UTC(2026, 11, 6) / 1000 && s.cls === "1" && s.side === 1)
            console.log(`例子 ETH ${tf} 1买 端点 ${new Date((b[s.gi].t + 8 * 3600) * 1000).toISOString().slice(5, 16)}（北京）${s.price}，第一次看到 ${new Date((b[s.k].t + step + 8 * 3600) * 1000).toISOString().slice(5, 16)} 收盘，收盘价 ${b[s.k].c}，隔 ${s.k - s.gi} 根`);
    }
    const loI = b.findIndex((x) => x.t >= START);
    const busy: Record<string, number> = {};
    for (const s of sights) {
      const ei = s.k + 1;
      if (ei >= b.length - 1 || b[ei].t < START) continue;
      const a = b[s.k].atr, d = s.side;
      if (!(a > 0)) continue;
      const stop = s.price - d * BUF * a, risk = d * (b[ei].o - stop);
      if (!(risk >= 0.3 * a && risk <= 8 * a)) continue;
      const j = hIdx[s.k];
      const pass: Record<string, boolean> = {
        F0: true,
        F1: j >= 0 && (d === 1 ? hi.b[j].c > hi.zg[j] : hi.b[j].c < hi.zd[j]),
        F2: j >= 0 && hi.lastSide[j] === d,
      };
      for (const c of [s.cls, "A"])
        for (const f of FIL) {
          if (!pass[f]) continue;
          for (const x of EXI) {
            const row = `${tf} ${c} ${f} ${x}`;
            if ((busy[row] ?? -1) >= ei) continue;
            const res = settle(b, fund, byK, step, ei, d, stop, x);
            busy[row] = res.xi;
            const rr: number[] = [];
            for (let q = 0; q < NRAND; q++) {
              const ri = loI + 1 + Math.floor(rnd() * (b.length - loI - 3));
              const ra = b[ri - 1].atr;
              if (!(ra > 0)) continue;
              rr.push(settle(b, fund, byK, step, ri, d, b[ri].o - (d * risk * ra) / a, x).r);
            }
            all.push({ coin, tf, row, ei, xi: res.xi, t: b[ei].t, tx: b[res.xi].t + step, dir: d, riskAtr: risk / a, r: res.r, rand: rr.reduce((p, v) => p + v, 0) / rr.length });
          }
        }
    }
    console.error(`${coin} ${tf} 完成：${sights.length} 个点，${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  }
}

const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sd = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1));
};
const tstat = (a: number[]) => mean(a) / (sd(a) / Math.sqrt(a.length));
// 正态近似的双侧 p
const pval = (t: number) => {
  const x = Math.abs(t) / Math.SQRT2, k = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k) * Math.exp(-x * x);
  return 1 - erf;
};
const f2 = (x: number) => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "—");
const pc = (x: number) => (Number.isFinite(x) ? (x * 100).toFixed(0) + "%" : "—");

const out: string[] = [];
const log = (s: string) => (console.log(s), out.push(s));
log(`E52 缠论买卖点按确认时刻入场  W=${W} FRESH=${FRESH} 止损端点外 ${BUF} ATR  成本 0.15% + 资金费率  随机 ${NRAND} 个/笔  币：${COINS.join(",")}`);

log("\n== 确认延迟和重画（BTC / ETH，2020 年起）==");
log("周期  币    类  点数   看到时离端点(根,中位)  看到时离端点(ATR,中位)  100根内消失");
for (const [k, rp] of Object.entries(rep))
  rp.forEach((r, i) => {
    const md = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
    log(`${k.slice(3).padEnd(4)}  ${k.slice(0, 3)}   ${i + 1}  ${String(r.n).padStart(5)}   ${String(md(r.delay) ?? "—").padStart(6)}               ${f2(md(r.dist) ?? NaN).padStart(6)}              ${pc(r.gone / r.n)}`);
  });

const ROWS = [...new Set(all.map((t) => t.row))].sort((a, b) => {
  const o = (r: string) => TFS.indexOf(r.split(" ")[0]) * 1000 + CLS.indexOf(r.split(" ")[1]) * 100 + FIL.indexOf(r.split(" ")[2]) * 10 + EXI.indexOf(r.split(" ")[3]);
  return o(a) - o(b);
});
type Sum = { row: string; n: number; win: number; r: number; rand: number; diff: number; t: number; p: number; q?: number; btc: number; eth: number; h1: number; h2: number; oos: number; oosN: number };
const sums: Sum[] = [];
const sel = (row: string, cs: string[], lo = START, hi = Infinity) => all.filter((t) => t.row === row && cs.includes(t.coin) && t.t >= lo && t.t < hi);
const dif = (ts: Trade[]) => ts.map((t) => t.r - t.rand);
for (const row of ROWS) {
  const be = sel(row, ["BTC", "ETH"]);
  if (be.length < 10) continue;
  const d = dif(be), t = tstat(d);
  const oo = sel(row, ["BTC", "ETH"], OOS);
  sums.push({
    row, n: be.length, win: be.filter((x) => x.r > 0).length / be.length, r: mean(be.map((x) => x.r)), rand: mean(be.map((x) => x.rand)), diff: mean(d), t, p: pval(t),
    btc: mean(dif(sel(row, ["BTC"]))), eth: mean(dif(sel(row, ["ETH"]))), h1: mean(dif(sel(row, ["BTC", "ETH"], START, MID))), h2: mean(dif(sel(row, ["BTC", "ETH"], MID, OOS))), oos: mean(dif(oo)), oosN: oo.length,
  });
}
// BH
const byP = [...sums].sort((a, b) => a.p - b.p);
let minQ = 1;
for (let i = byP.length - 1; i >= 0; i--) (minQ = Math.min(minQ, (byP[i].p * byP.length) / (i + 1))), (byP[i].q = minQ);
const pass = (s: Sum) => s.diff >= 0.1 && s.q! < 0.05 && [s.btc, s.eth, s.h1, s.h2, s.oos].every((x) => Math.sign(x) === Math.sign(s.diff));

log(`\n== 全部 ${sums.length} 行（BTC+ETH，对同方向、同止损、同离场的随机入场；差R = 平均R − 随机R）==`);
log("周期 类 过滤 离场    笔数  胜率   平均R  随机R   差R     t     q    BTC差  ETH差  前半   后半   样本外(笔)  达标");
for (const s of sums)
  log(
    `${s.row.padEnd(14)} ${String(s.n).padStart(5)}  ${pc(s.win).padStart(4)}  ${f2(s.r).padStart(6)} ${f2(s.rand).padStart(6)} ${f2(s.diff).padStart(6)} ${f2(s.t).padStart(5)}  ${s.q!.toFixed(2)}  ${f2(s.btc).padStart(5)}  ${f2(s.eth).padStart(5)}  ${f2(s.h1).padStart(5)}  ${f2(s.h2).padStart(5)}  ${f2(s.oos).padStart(5)}(${String(s.oosN).padStart(4)})   ${pass(s) ? "是" : ""}`,
  );
log(`\n达标行数：${sums.filter(pass).length} / ${sums.length}`);
const top = [...sums].sort((a, b) => b.diff - a.diff).slice(0, 8);
log("对随机差R最高的 8 行（事后挑出来的，只作参考）：" + top.map((s) => `${s.row} ${f2(s.diff)}（q ${s.q!.toFixed(2)}，样本外 ${f2(s.oos)}）`).join("；"));

// 1000U 模拟
function simulate(name: string, row: string, cs: string[]) {
  const ts = all.filter((t) => t.row === row && cs.includes(t.coin)).sort((a, b) => a.tx - b.tx);
  if (!ts.length) return;
  let eq = 1000, peak = 1000, dd = 0;
  const curve: [number, number][] = [];
  for (const t of ts) {
    eq *= 1 + 0.01 * t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, 1 - eq / peak);
    curve.push([t.tx, eq]);
  }
  const wins = ts.filter((t) => t.r > 0), losses = ts.filter((t) => t.r <= 0);
  const days = (ts.at(-1)!.tx - ts[0].t) / 86400;
  log(`\n== 模拟：${name}（${row}，${cs.join(" + ")}，1000U、每笔风险 1%、复利）==`);
  log(`  ${ts.length} 笔（约每周 ${((ts.length / days) * 7).toFixed(1)} 笔），胜率 ${pc(wins.length / ts.length)}，平均赚 ${f2(mean(wins.map((t) => t.r)))}R / 平均亏 ${f2(mean(losses.map((t) => t.r)))}R（盈亏比 ${(mean(wins.map((t) => t.r)) / -mean(losses.map((t) => t.r))).toFixed(2)}），每笔 ${f2(mean(ts.map((t) => t.r)))}R（随机 ${f2(mean(ts.map((t) => t.rand)))}R）`);
  log(`  2020 年起 1000U → ${eq.toFixed(0)}U，最大回撤 ${pc(dd)}`);
  for (const [lab, span] of [["一周", 7], ["一个月", 30]] as const) {
    for (const [seg, lo, hi] of [["2020 年起", START, Infinity], ["最近 12 个月", OOS, Infinity]] as const) {
      const rets: number[] = [];
      for (let d0 = Math.max(lo, ts[0].t); d0 + span * 86400 <= ts.at(-1)!.tx && d0 < hi; d0 += 86400) {
        let m = 1;
        for (const t of ts) if (t.tx >= d0 && t.tx < d0 + span * 86400) m *= 1 + 0.01 * t.r;
        rets.push((m - 1) * 1000);
      }
      rets.sort((a, b) => a - b);
      const q = (p: number) => rets[Math.floor(p * (rets.length - 1))];
      log(`  任意${lab}（${seg}，${rets.length} 个起点）：1000U 赚亏中位 ${q(0.5).toFixed(0)}U，10% 的时候 ≤ ${q(0.1).toFixed(0)}U，90% 的时候 ≤ ${q(0.9).toFixed(0)}U，赚钱的比例 ${pc(rets.filter((x) => x > 0).length / rets.length)}，最差 ${q(0).toFixed(0)}U`);
    }
  }
}
simulate("短线单", "15m A F2 X2", ["BTC", "ETH"]);
simulate("趋势单", "4h A F2 XC", ["BTC", "ETH"]);
for (const s of top.slice(0, 2)) simulate(`事后最好的行（不是事先定的）`, s.row, ["BTC", "ETH"]);

if (process.env.OUT) writeFileSync(process.env.OUT, out.join("\n") + "\n");
