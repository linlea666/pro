import type { Candle } from "../types.ts";
import { bearishEngulf } from "./quote.ts";
import { barShape } from "../ta/barshape.ts";
import { atrSeries } from "../ta/risk.ts";
import { structureSeries, type StructureState } from "../ta/structure.ts";

export const HOUR = 3600;
export const START = Date.parse("2026-11-27T00:00:00Z") / 1000;
export const TOL = 0.005;
const FRONT = 63_000;
export const FRONT_ENTRY = FRONT * (1 - TOL);
const CAP = 66_000;
export const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });

/** Only complete UTC-aligned groups. The anchor is Monday for weekly bars. */
export function aggregate(c: Candle[], step: number, count: number, anchor = 0): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i + count <= c.length; i++) {
    if ((c[i].t - anchor) % (count * step) !== 0) continue;
    const group = c.slice(i, i + count);
    if (!group.every((b, j) => b.t === group[0].t + j * step)) continue;
    out.push({ t: group[0].t, o: group[0].o, c: group[count - 1].c, h: Math.max(...group.map(b => b.h)),
      l: Math.min(...group.map(b => b.l)), v: group.reduce((sum, b) => sum + b.v, 0) });
    i += count - 1;
  }
  return out;
}

type Stage = "等待测试前高" | "反弹试高" | "观察回落" | "低位观察" | "低位后的反弹" | "大反弹后转弱" | "提前转牛条件已满足";
export interface ScenarioEvent { end: number; title: string; detail: string; shape: boolean }
export function structureText(s?: StructureState) {
  if (!s) return "4 小时结构数据不足";
  if (s.state === "up" && s.breach === "broken") return "4 小时上升结构已破坏";
  if (s.state === "up") return "4 小时高点、低点均抬高";
  if (s.state === "down") return "4 小时高点、低点均降低";
  return "4 小时结构处于过渡或区间";
}

type BullEvidence = (end: number, low: number | null, knownAt: number) => boolean;

export function evaluateBtc(hours: Candle[], at: number, bullEvidence?: BullEvidence) {
  const bars = hours.filter(b => b.t + HOUR <= at);
  const four = aggregate(bars, HOUR, 4);
  const structure = structureSeries(four, atrSeries(four));
  const events: ScenarioEvent[] = [];
  let stage: Stage = "等待测试前高";
  let peak = 0, lastAlertPeak = 0, pendingLow: number | null = null;
  let low = Infinity, lowTime = 0, reached = 0;
  let actualPeak = 0;
  let lowConfirmedAt: number | null = null;
  let pendingHigh = Infinity;
  let capTouched = false, exceeded = false, below52 = false, deep = false;
  let reboundFloor = 0, retestArmed = false;
  let targetReached = false;
  let anchorLow: number | null = null;
  let j = -1;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], end = b.t + HOUR;
    const previousFour = j;
    while (j + 1 < four.length && four[j + 1].t + 4 * HOUR <= end) j++;
    if (b.t < START) continue;
    const s = structure[j];
    const note = (title: string, detail: string, shape = false) => events.push({ end, title, detail, shape });
    if (stage === "提前转牛条件已满足") continue;
    if (previousFour !== j && s?.state === "up" && s.breach === "none" && bullEvidence?.(end, anchorLow, lowConfirmedAt ?? START)) {
      stage = "提前转牛条件已满足";
      note(stage, "三日线回踩、放量突破与均线上拐，周线再次挑战零轴后站稳走高，4 小时结构向上。结束本期下跌预案。");
      continue;
    }
    const breaks = previousFour !== j && ((s?.state === "up" && s.breach === "broken" && structure[previousFour]?.breach !== "broken") ||
      (s?.state === "down" && structure[previousFour]?.state !== "down"));
    if (b.h > pendingHigh) pendingLow = null;
    if (pendingLow !== null && b.c < pendingLow) {
      note("小时收盘跌破形态低点", `收于 ${price(b.c)}，形态低点 ${price(pendingLow)}。`);
      pendingLow = null;
    }
    if (b.l <= 55_000 * (1 + TOL) && stage !== "低位后的反弹" && stage !== "大反弹后转弱") {
      if (stage === "等待测试前高" && b.h >= FRONT_ENTRY) {
        note("同一小时覆盖前高与前低", "小时 OHLC 无法判断先后，仅记录触及并转入低位观察。");
      }
      if (stage !== "低位观察") note("进入前低观察", `最低 ${price(b.l)}；视频前低约 55,000。`);
      stage = "低位观察";
      pendingLow = null;
    }
    if (stage === "低位后的反弹" && anchorLow !== null && b.l < anchorLow) {
      note("跌破反弹锚点", `最低 ${price(b.l)}，重新观察低点。`);
      stage = "低位观察";
      anchorLow = null;
      lowConfirmedAt = null;
      pendingLow = null;
      reached = 0;
    }
    if (stage === "低位观察") {
      if (b.l < 52_000 && !below52) {
        below52 = true;
        note("下探 52,000 以下", `最低 ${price(b.l)}；视频假设低点为 51,200。`);
      }
      if (!targetReached && b.l <= 51_200 && b.h >= 50_000) {
        targetReached = true;
        note("触及主要低位目标", `本小时区间 ${price(b.l)}–${price(b.h)}，视频目标约 50,000–51,200。`);
      }
      if (b.l < low) { low = b.l; lowTime = b.t; }
      // Confirm the actual hourly low via a subsequently confirmed 4h swing.
      if (s?.lastLow && s.lastLow.price === low && s.lastLow.t <= lowTime && lowTime < s.lastLow.t + 4 * HOUR) {
        stage = "低位后的反弹";
        anchorLow = low;
        lowConfirmedAt = end;
        lastAlertPeak = 0;
        peak = 0;
        retestArmed = false;
        reboundFloor = low;
        note("低位反弹已确认", `4 小时摆动低点 ${price(low)} 已确认，开始跟踪反弹档位。`);
      } else continue;
    }
    if (stage === "低位后的反弹") {
      for (const target of [65_100, 69_400, 73_700, 77_000]) {
        if (target > reached && b.h >= target) {
          reached = target;
          note("抵达视频反弹测算位", `原图 ${price(target)}，本小时最高 ${price(b.h)}。`);
        }
      }
      if (s?.state === "up" && s.protective) reboundFloor = Math.max(reboundFloor, s.protective.price);
      if (breaks || (previousFour !== j && four[j].c < reboundFloor)) {
        stage = "大反弹后转弱";
        note(stage, structureText(s));
      }
    }
    if (stage === "大反弹后转弱" && !deep && b.l <= 41_500) {
      deep = true;
      note("进入深跌观察区", `最低 ${price(b.l)}；视频参照 41,500／40,000。`);
    }
    if (stage === "等待测试前高" && b.h >= FRONT_ENTRY) {
      stage = "反弹试高";
      note("开始观察反弹试高", `最高 ${price(b.h)}，进入约 63,000 前高附近。`);
    }
    const rebound = stage === "低位后的反弹";
    if (stage !== "反弹试高" && !(rebound && reached > 0)) continue;
    if (!rebound && !capTouched && b.h >= 65_000) {
      capTouched = true;
      note("触及预估压力带下沿", `本小时最高 ${price(b.h)}。`);
    }
    if (!rebound && !exceeded && b.h > CAP) {
      exceeded = true;
      note("越过预估上沿，继续观察", `最高 ${price(b.h)}，预估上沿 66,000。`);
    }
    peak = Math.max(peak, b.h);
    if (!rebound) actualPeak = peak;
    const prev = bars[i - 1];
    const engulf = bearishEngulf(prev, b);
    const wick = barShape(bars, i);
    const near = peak * (1 - TOL);
    const shapes: string[] = [];
    if (wick?.longWick === "upper" && b.h >= near) shapes.push("长上影");
    if (engulf && (b.h >= near || (prev.t >= START && prev.h >= near))) shapes.push("看跌吞没");
    const newTest = peak > lastAlertPeak || (retestArmed && b.h >= near);
    if (shapes.length && newTest) {
      const label = lastAlertPeak ? "再次试高" : "首次";
      const deviation = !rebound && peak > CAP ? `，试高点高于预估上沿 ${((peak / CAP - 1) * 100).toFixed(1)}%` : "";
      const lastTest = lastAlertPeak > 0 ? `上次形态对应高点 ${price(lastAlertPeak)}。` : "";
      const wickDetail = shapes.includes("长上影") ? `上影占振幅 ${wick?.upperPct}%。` : "";
      note(`${rebound ? "低位反弹 · " : ""}${label}出现${shapes.join("、")}`, `试高点 ${price(peak)}，小时最高 ${price(b.h)}、收于 ${price(b.c)}${deviation}。${lastTest}${wickDetail}${structureText(s)}。`, true);
      lastAlertPeak = peak;
      retestArmed = false;
      pendingHigh = engulf ? Math.max(prev.h, b.h) : b.h;
      pendingLow = engulf ? Math.min(prev.l, b.l) : b.l;
    }
    if (b.h < near) retestArmed = true;
    if (!rebound && breaks) {
      stage = "观察回落";
      note("4 小时结构转弱，结束本轮试高观察", structureText(s));
    }
  }
  return { stage, events, peak: actualPeak, lowConfirmedAt, last: bars.at(-1), anchorLow, low: Number.isFinite(low) ? low : null, four: structure[j] };
}
