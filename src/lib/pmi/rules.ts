/**
 * Frozen research defaults, descriptive only. Do not tune against known cases.
 * RULES holds every threshold that can change a classification or a research number.
 */
export const RULES = Object.freeze({
  version: "pmi-btc-1.0.0",
  researchVersion: "pmi-study-1.1.1",
  delay: 900,
  hour: 3600,
  ratioAge: 1800,
  oiAge: 7200,
  anchorTolerance: 3600,
  rankDays: 365,
  minRankDays: 90,
  coverage: 0.8,
  volDays: 30,
  volCoverage: 0.9,
  longRank: 0.95,
  shortRank: 0.05,
  risePP: 3,
  buildRank: 0.7,
  reduceRank: 0.3,
  flushRank: 0.1,
  buyRank: 0.8,
  sellRank: 0.2,
  localZ: 0.75,
  bgZ: 1,
  eventExitHours: 4,
  cost: 0.0015,
  horizons: [4, 24, 72, 168] as readonly number[],
});

/**
 * Confirmation / invalidation of the S11 / S12 candidates. Versioned separately from RULES because it only
 * decides when a candidate may be labelled as a confirmed local turn, never which state applies.
 */
export const CONFIRM = Object.freeze({
  /**
   * 1.2.0 (2026-12-09): a candidate is one event with an id, a creation time and an expiry. It is confirmed
   * at most once, ends on confirmation, invalidation or expiry, and a new one on the same side needs the
   * candidate condition to have been absent for `rearmHours` first. 1.1.0 kept a candidate alive until
   * price broke it and re-confirmed it every hour the breakout held. The two hour counts are fixed before
   * any run: the 72-hour horizon and RULES.eventExitHours, never fitted to a case.
   */
  version: "pmi-confirm-1.2.0",
  /** Two consecutive 1h closes beyond the previous 24h extreme, spot order flow not reversed. */
  bars: 2,
  ttlHours: 72,
  rearmHours: 4,
});

/** Version of the V2 dimensions and families (thresholds in v2.ts, V2). */
export const V2_VERSION = "pmi-v2-1.0.0";

/** What a stored state was computed with: a state can change while the frame stays the same. */
export const ENGINE_VERSION = `${RULES.version}+${CONFIRM.version}+${V2_VERSION}`;

/**
 * A live decision is recorded only when the job computed it within this many seconds of its decision time;
 * anything later is a recomputation and stays in pmi_states, never in the live log.
 */
export const LIVE_MAX_LAG = 3600;

/**
 * Display-only parameters. Nothing here may be read by features.ts / state.ts / evidence.ts:
 * they only format what the engine already decided. A unit test enforces that.
 */
export const DISPLAY = Object.freeze({
  version: "pmi-display-1.0.0",
  tinyOiChange: 0.01,
  tinyShareChangePP: 1,
  tinyImbalance: 0.02,
  tinyFundingF8: 0.00002,
  leverageExamples: [1, 5, 10, 20] as readonly number[],
  /** Coinbase premium within this of zero reads as "no difference". */
  premiumFlat: 0.0003,
  /** Event timeline: hours back and at most this many entries. */
  timelineHours: 168,
  timelineMax: 30,
  notional: 10000,
});

export const LABELS = {
  S00: "未形成明确结构",
  S01: "逆势多头积累候选",
  S02: "逆势空头积累候选",
  S03: "下跌中的仓位退出",
  S04: "上涨中的仓位退出",
  S05: "上行新增仓位、现货支持",
  S06: "下行新增仓位、现货卖压",
  S07: "合约买盘主导上涨候选",
  S08: "合约卖盘主导下跌候选",
  S09: "多头陷阱风险候选",
  S10: "空头陷阱风险候选",
  S11: "下方反转候选",
  S12: "上方反转候选",
  unknown: "证据不足，暂不判断",
  conflict: "证据分歧",
} as const;

/** Plain-language wording for a term; the professional mode keeps the formula next to it. */
export const PLAIN = {
  rank: {
    term: "历史分位",
    plain: "和自己过去的同类读数比，现在排第几。目标是过去 365 天；历史不够时用实际已有的天数（至少 90 天），页面会写出实际用了多少天。95% 表示比这段时间里 95% 的时候都高。",
    formula: "rank=(#past<x+0.5*#past=x)/n，只用更早的样本",
  },
  z: {
    term: "z 值",
    plain: "这段涨跌相当于自己平时波动（过去 30 天）的几倍。1 倍是平常，越大越少见。",
    formula: "z_h=ln(P_t/P_{t-h})/(sigma*sqrt(h))，sigma=1.4826*MAD(1h 收益)",
  },
  imbalance: {
    term: "主动成交不平衡",
    plain: "主动买和主动卖谁多。+0.2 表示主动买比主动卖多出总成交量的 20%。",
    formula: "imbalance=(2*buy-total)/total，4 小时窗口",
  },
  cvd: {
    term: "CVD",
    plain: "把每小时的「主动买减主动卖」一直加起来，只看方向变化，不看绝对金额。",
    formula: "Σ(2*buy-total)，起点可重置",
  },
  oi: {
    term: "未平仓合约数量 OI",
    plain: "现在还开着的合约有多少。它增加只说明有新增合约，不说明是谁在开多还是开空。",
    formula: "OI_t/OI_{t-h}-1，基础币数量口径",
  },
  funding: {
    term: "资金费率",
    plain: "每隔一段时间，多头和空头之间互相付的钱。正数表示多头付给空头。",
    formula: "f8=已结算费率*8/实际周期，90 天分位",
  },
  share: {
    term: "多空账户占比",
    plain: "按账户个数数：100 个账户里有多少个持多头。这是人数，不是资金量。",
    formula: "long=R/(1+R)，有原始占比时优先用原始值",
  },
  topAccount: {
    term: "大户账户多空比",
    plain: "交易所按保证金余额（含浮动盈亏）排前 20% 的账户，按个数数多空。名单会随余额变化，不是固定一批人。",
    formula: "同全账户口径，样本为大额保证金账户",
  },
  topPosition: {
    term: "大户持仓多空比",
    plain: "同一批大户账户，按持仓规模算多空占比。这是仓位大小，不是人数。",
    formula: "同全账户口径，按持仓量加权",
  },
  divergence: {
    term: "人数与仓位分歧",
    plain: "全账户多头占比 减去 大户持仓多头占比。正数表示人数上偏多、仓位上没那么偏多。",
    formula: "D1=ln(R_all)-ln(R_topAccount)，D2=ln(R_topAccount)-ln(R_topPosition)",
  },
} as const;

/** OI x price combinations. Description only: it never says which side opened. */
export const QUADRANT_LABELS = {
  priceUpOiUp: "价格上涨 + 未平仓增加：有人在新增合约，方向无法从这两个数判断",
  priceUpOiDown: "价格上涨 + 未平仓减少：有合约在平掉，方向无法从这两个数判断",
  priceDownOiUp: "价格下跌 + 未平仓增加：有人在新增合约，方向无法从这两个数判断",
  priceDownOiDown: "价格下跌 + 未平仓减少：有合约在平掉，方向无法从这两个数判断",
} as const;
