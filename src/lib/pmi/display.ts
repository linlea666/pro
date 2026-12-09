import type { Rank, Frame, MarketState } from "./types.ts";
import type { Dim, DimKey, Phase } from "./v2.ts";
import { V2 } from "./v2.ts";
import { DISPLAY, LABELS, RULES } from "./rules.ts";
/**
 * Display only: the engine never imports this file. Every sentence here describes what the engine already
 * decided; nothing here forecasts a direction or turns a description into a trade.
 */

/**
 * The reference window of a historical rank as it actually was. A rank needs at least RULES.minRankDays of
 * history, so a "365-day" rank can stand on as little as 90 days; the page must say so instead of 365.
 */
export function rankWindow(rank: Rank, targetDays: number) {
  const days = Math.floor(rank.spanHours / 24);
  return days >= targetDays
    ? `过去 ${targetDays} 天`
    : `已有的 ${days} 天（不足 ${targetDays} 天）`;
}

const pc = (x: number | null | undefined, d = 1) => (x == null ? "暂无" : `${(x * 100).toFixed(d)}%`);
const signed = (x: number, d = 1) => `${x > 0 ? "+" : ""}${x.toFixed(d)}`;

export const DIM_NAMES: Record<DimKey, string> = {
  accounts: "账户行为",
  leverage: "杠杆周期（OI）",
  flow: "主动成交",
  response: "价格响应",
  funding: "资金成本",
  external: "外部现货需求",
};
export const PHASE_NAMES: Record<Phase, string> = {
  enter: "刚出现",
  hold: "持续中",
  ease: "在减弱",
  exit: "刚结束",
  none: "无明显变化",
  invalid: "数据缺失",
};
const DIRECTION_NAMES: Record<string, string> = {
  "accounts:long": "多头账户处于历史高位",
  "accounts:short": "空头账户处于历史高位",
  "leverage:build": "未平仓合约在积累",
  "leverage:reduce": "未平仓合约在减少",
  "leverage:flush": "未平仓合约明显出清",
  "flow:buy": "主动买入占优",
  "flow:sell": "主动卖出占优",
  "flow:mixed": "合约与现货主动成交方向相反",
  "response:weaker": "价格比成交该有的弱",
  "response:stronger": "价格比成交该有的强",
  "funding:longsPay": "多头付的资金费处于高位",
  "funding:shortsPay": "空头付的资金费处于高位",
  "external:premium": "Coinbase 现货价高于币安",
  "external:discount": "Coinbase 现货价低于币安",
};
export const directionName = (key: DimKey, dir: string | null) =>
  dir == null ? "无明显变化" : dir === "?" ? "数据缺失" : (DIRECTION_NAMES[`${key}:${dir}`] ?? dir);

/** When an active dimension stops holding. The same thresholds the engine uses, in words. */
export function invalidation(d: Dim): string | null {
  if (d.direction == null) return null;
  const hi = (v: number) => `${Math.round(v * 100)}%`;
  switch (`${d.key}:${d.direction}`) {
    case "accounts:long":
      return `全账户多头占比的历史分位回到 ${hi(V2.tiltRank)} 以下即结束`;
    case "accounts:short":
      return `全账户多头占比的历史分位回到 ${hi(1 - V2.tiltRank)} 以上即结束`;
    case "leverage:build":
      return `OI 24 小时变化转为减少，或分位回到 ${hi(RULES.buildRank)} 以下即结束`;
    case "leverage:reduce":
    case "leverage:flush":
      return `OI 24 小时变化转为增加，或分位回到 ${hi(RULES.reduceRank)} 以上即结束`;
    case "flow:buy":
    case "flow:sell":
    case "flow:mixed":
      return `合约和现货主动成交的分位都回到 ${hi(1 - V2.flowRank)}–${hi(V2.flowRank)} 之间即结束`;
    case "response:weaker":
    case "response:stronger":
      return `价格响应残差回到 ±${V2.responseResidual} 以内即结束`;
    case "funding:longsPay":
    case "funding:shortsPay":
      return `8 小时资金费的 90 天分位回到 ${hi(1 - V2.fundingRank)}–${hi(V2.fundingRank)} 之间即结束`;
    default:
      return null;
  }
}

export interface External {
  premium: { value: number; t: number } | null;
  etf: { day: string; flow: number } | null;
}
/** The sixth dimension, read at request time from the spot-premium and ETF tables. Never researched here. */
export function externalDim(x: External): Dim {
  const p = x.premium?.value ?? null;
  return {
    key: "external",
    direction:
      p == null ? null : p > DISPLAY.premiumFlat ? "premium" : p < -DISPLAY.premiumFlat ? "discount" : null,
    value: p,
    unit: "premium",
    speed: null,
    rank: null,
    phase: p == null ? "invalid" : "none",
    since: null,
    hours: 0,
    quality: p == null ? "missing" : x.etf ? "ok" : "partial",
    sources: ["Coinbase BTC-USD / Binance BTCUSDT / USDT-USD 1h", "US spot BTC ETF daily net flow (TFTC)"],
  };
}

export interface Snapshot {
  all: number | null;
  topAccount: number | null;
  topPosition: number | null;
}
export interface Question {
  id: "crowd" | "positions" | "agree" | "spot" | "response" | "edge";
  question: string;
  answer: string;
  detail: string;
  quality: "ok" | "partial" | "missing";
}
export interface ResearchSummary {
  /** Hypotheses that passed every retrospective gate, per study. */
  passed: { version: string; passed: number; total: number }[];
  forwardValidated: boolean;
}

/**
 * The six questions of the beginner view. Each answer is a description of now with its numbers; the last
 * one is the research record, which today is "no validated edge".
 */
export function sixQuestions(
  f: Frame,
  dims: Dim[],
  ext: Dim,
  compare: { h24: Snapshot | null; d7: Snapshot | null },
  research: ResearchSummary,
): Question[] {
  const dim = (k: DimKey) => dims.find((d) => d.key === k);
  const all = f.accounts.all,
    acc = dim("accounts");
  const crowd: Question = {
    id: "crowd",
    question: "哪边的账户更拥挤？",
    answer: !all.share
      ? "数据缺失"
      : acc?.direction === "long"
        ? "多头账户（处于自身历史高位）"
        : acc?.direction === "short"
          ? "空头账户（处于自身历史高位）"
          : all.share.long >= 0.5
            ? "多头账户略多，但不在历史极端"
            : "空头账户略多，但不在历史极端",
    detail: all.share
      ? `全账户 ${pc(all.share.long, 0)} 净多、${pc(all.share.short, 0)} 净空（按账户个数，不是资金）${all.rank.value == null ? "；历史不足，暂不判断是否极端" : `；和${rankWindow(all.rank, RULES.rankDays)}比排第 ${Math.round(all.rank.value * 100)} 百分位`}${acc && acc.direction ? `，已持续 ${acc.hours} 小时（${PHASE_NAMES[acc.phase]}）` : ""}。`
      : "账户多空比缺失或过期。",
    quality: acc?.quality ?? "missing",
  };
  const lev = dim("leverage");
  const positions: Question = {
    id: "positions",
    question: "仓位在增加还是减少？",
    answer:
      f.oi.change24 == null
        ? "数据缺失"
        : lev?.direction === "build"
          ? "在增加（明显）"
          : lev?.direction === "flush"
            ? "在减少（明显出清）"
            : lev?.direction === "reduce"
              ? "在减少（明显）"
              : f.oi.change24 > 0
                ? "略有增加"
                : "略有减少",
    detail:
      f.oi.change24 == null
        ? "未平仓合约（OI）缺失或过期。"
        : `OI 24 小时 ${signed(f.oi.change24 * 100, 2)}%${f.oi.change168 == null ? "" : `、7 天 ${signed(f.oi.change168 * 100, 2)}%`}。OI 增减只说明有合约在开或在平，不说明是谁。`,
    quality: lev?.quality ?? "missing",
  };
  const shares = [all.share?.long, f.accounts.topAccount.share?.long, f.accounts.topPosition.share?.long];
  const sides = shares.map((x) => (x == null ? null : x >= 0.5 ? "多" : "空"));
  const agree: Question = {
    id: "agree",
    question: "大小账户方向一致吗？",
    answer: sides.includes(null)
      ? "数据缺失"
      : sides.every((x) => x === sides[0])
        ? `一致偏${sides[0]}`
        : `不一致：全账户偏${sides[0]}、大户账户偏${sides[1]}、大户持仓偏${sides[2]}`,
    detail: `全账户 ${pc(shares[0], 0)} / 大户账户 ${pc(shares[1], 0)} / 大户持仓 ${pc(shares[2], 0)} 净多${compare.h24 ? `；24 小时前 ${pc(compare.h24.all, 0)} / ${pc(compare.h24.topAccount, 0)} / ${pc(compare.h24.topPosition, 0)}` : ""}${compare.d7 ? `；7 天前 ${pc(compare.d7.all, 0)} / ${pc(compare.d7.topAccount, 0)} / ${pc(compare.d7.topPosition, 0)}` : ""}。大户名单随保证金余额变化，不是固定一批人。`,
    quality: sides.includes(null) ? "missing" : "ok",
  };
  const flow = dim("flow");
  const spotSide = f.spotRank.value == null ? null : f.spotRank.value >= V2.flowRank ? "买" : f.spotRank.value <= 1 - V2.flowRank ? "卖" : null;
  const spot: Question = {
    id: "spot",
    question: "现货在支持吗？",
    answer: !f.spotFlow
      ? "数据缺失"
      : flow?.direction === "mixed"
        ? "不支持：现货和合约主动成交方向相反"
        : spotSide === "买"
          ? "现货主动买入占优"
          : spotSide === "卖"
            ? "现货主动卖出占优"
            : "现货没有明显偏向",
    detail: `币安现货 4 小时主动成交不平衡 ${f.spotFlow ? signed(f.spotFlow.imbalance, 3) : "暂无"}、合约 ${f.perpFlow ? signed(f.perpFlow.imbalance, 3) : "暂无"}${ext.value == null ? "" : `；Coinbase 对币安溢价 ${signed(ext.value * 100, 3)}%（${directionName("external", ext.direction)}）`}。`,
    quality: flow?.quality ?? "missing",
  };
  const resp = dim("response");
  const response: Question = {
    id: "response",
    question: "价格对成交的反应变了吗？",
    answer:
      resp?.value == null
        ? "历史不足，暂不判断"
        : resp.direction === "weaker"
          ? "变弱了：成交偏买，价格却没跟上"
          : resp.direction === "stronger"
            ? "变强了：价格比成交该有的强"
            : "没有明显变化",
    detail:
      resp?.value == null
        ? "需要过去 90 天的价格和主动成交来估计正常的反应。"
        : `价格 4 小时变化是平时波动的 ${f.z4 == null ? "—" : signed(f.z4, 2)} 倍；按过去 90 天的关系，它和合约主动成交该有的变化差了 ${signed(resp.value, 2)} 个标准差。`,
    quality: resp?.quality ?? "missing",
  };
  const passed = research.passed.reduce((n, x) => n + x.passed, 0);
  const studies = research.passed.filter((x) => x.total > 0);
  const edge: Question = {
    id: "edge",
    question: "历史上有经过验证的优势吗？",
    answer: research.forwardValidated ? "有（前瞻已验证）" : "没有",
    detail: `${studies.length ? `${studies.map((x) => `${x.version} 回顾性 ${x.passed}/${x.total} 项通过`).join("；")}。` : "这个时点还没有生成研究报告（回放不读取之后才生成的报告）。"}${passed ? "回顾性通过的还没经过前瞻验证，不作交易依据。" : ""}前瞻验证从 2026-12-09 起按真实运行记录累计，尚未完成。以上都是描述，不是开仓信号。`,
    quality: "ok",
  };
  return [crowd, positions, agree, spot, response, edge];
}

/** A sentence for the market environment, also when no state's full conditions hold (S00). */
export function environment(state: MarketState, dims: Dim[], ext: Dim) {
  const active = [...dims, ext].filter((d) => d.direction != null && d.quality !== "missing");
  const missing = [...dims, ext].filter((d) => d.quality === "missing");
  const parts = active.map((d) => `${directionName(d.key, d.direction)}（${PHASE_NAMES[d.phase]}）`);
  const head =
    state.primary === "S00"
      ? "目前没有一种结构的全部条件同时成立。"
      : state.primary === "unknown"
        ? "部分结构需要的读数缺失，不判断结构。"
        : `结构描述：${LABELS[state.primary]}。`;
  return `${head}${parts.length ? `正在发生的：${parts.join("；")}。` : "各维度都没有明显偏向。"}${missing.length ? `缺数据：${missing.map((d) => DIM_NAMES[d.key]).join("、")}。` : ""}`;
}

export interface TimelinePoint {
  asOf: number;
  state: string;
  confirmed: boolean;
  dirs?: Record<string, string | null>;
}
export interface TimelineEvent {
  asOf: number;
  kind: "dimension" | "state";
  key: string;
  from: string | null;
  to: string | null;
  text: string;
}
/** What changed hour to hour, newest first: dimension directions and the structure label. */
export function timeline(points: TimelinePoint[]): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (b.state !== a.state)
      out.push({
        asOf: b.asOf,
        kind: "state",
        key: "state",
        from: a.state,
        to: b.state,
        text: `结构：${LABELS[a.state as keyof typeof LABELS] ?? a.state} → ${LABELS[b.state as keyof typeof LABELS] ?? b.state}${b.confirmed ? "（已确认）" : ""}`,
      });
    for (const key of Object.keys(b.dirs ?? {}) as DimKey[]) {
      const x = a.dirs?.[key] ?? null,
        y = b.dirs?.[key] ?? null;
      // a reading going missing is shown on the dimension itself, not as an event
      if (x === y || a.dirs == null || x === "?" || y === "?") continue;
      out.push({
        asOf: b.asOf,
        kind: "dimension",
        key,
        from: x,
        to: y,
        text:
          y == null
            ? `${DIM_NAMES[key]}：${directionName(key, x)} 结束`
            : `${DIM_NAMES[key]}：${directionName(key, y)}${x != null && x !== "?" ? `（之前：${directionName(key, x)}）` : ""}`,
      });
    }
  }
  return out.reverse().slice(0, DISPLAY.timelineMax);
}
