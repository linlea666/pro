import { createHash } from "node:crypto";

/**
 * 震荡智能 V4.0 的全部参数（从 Pine V3.3 的默认输入照搬，2026-11-28）。都是“初始研究设定”，不代表已验证有效。
 * 改任何一项都会换 `configHash`，服务器为新的 hash 另起一条状态，旧事件保留。
 */
export const RANGE_RULES = {
  /** 震荡检测长度 N */
  n: 20,
  /** ATR 长度（本版） */
  atrN: 20,
  /** 区间敏感度：HH − LL ≤ K × ATR */
  sens: 4,
  /** 箱体引擎：R0 ATR / R1 + ER / R2 + 压缩 / R3 + ER 和上下沿触达 */
  detector: "R0" as Detector,
  erMax: 0.35,
  compressMax: 0.85,
  touchMin: 2,
  /** 边界观察区（箱宽 %） */
  edge: 20,
  /** 成交量分布行数（箱体固定分桶） */
  rows: 12,
  /** 价值区（%） */
  vaPct: 70,
  /** 方向中性阈值（%） */
  neutral: 5,
  /** 位置模型中性阈值 */
  positionNeutral: 10,
  /** 持续性窗口（近期净量看几根） */
  cvdN: 5,
  /** 箱体有效覆盖门槛（%），整段净量要求 */
  minCoverage: 95,
  /** 每根足迹最多几行，超了整根算缺失 */
  rowBudget: 1500,
  /** 吸收：先前触达样本数 / 局部净量阈值 % / 量倍数 / 拒绝幅度 ATR / 样本池 */
  absSamples: 8,
  absRatio: 10,
  absVolX: 1.5,
  absRejectAtr: 0.25,
  absPool: 20,
  /** 旧版边界吸收的样本数 */
  legacyAbsSamples: 20,
  /** 堆叠失衡：最少连续档、对角倍数 */
  stackMin: 3,
  imbalanceX: 3,
  /** 旧 CLV 蓄势预警线 */
  warn: 80,
  /** V3.3 联合预警 */
  jointCut: 75,
  persistN: 2,
  forecastN: 10,
  jointNeutral: 5,
  strengthFull: 15,
  minJointCoverage: 100,
  shockFilter: true,
  shockAtr: 2.5,
  /** 突破后：幅度确认 / 回踩容差 / 跟踪根数 / 风险参考 */
  confirmBuffer: 0.15,
  retestAtr: 0.25,
  followN: 6,
  stopAtr: 1,
  /** LuxAlgo 原版基准首次预警分数 */
  originalCut: 80,
  /** 无箱体时的参考位：回看根数、左右确认根数、两级最小间隔（ATR） */
  refN: 90,
  pivotN: 3,
  refGap: 0.5,
} as const;

export type Detector = "R0" | "R1" | "R2" | "R3";
export type RangeRules = { -readonly [K in keyof typeof RANGE_RULES]: (typeof RANGE_RULES)[K] extends boolean ? boolean : (typeof RANGE_RULES)[K] extends number ? number : (typeof RANGE_RULES)[K] };

export const ALGO_VERSION = "4.0.0";

/** 参数的稳定 hash（键排序后取 sha256 前 12 位） */
export function configHash(rules: RangeRules = RANGE_RULES): string {
  const keys = Object.keys(rules).sort();
  const body = JSON.stringify(keys.map((k) => [k, (rules as Record<string, unknown>)[k]]));
  return createHash("sha256").update(`${ALGO_VERSION}|${body}`).digest("hex").slice(0, 12);
}

/** 足迹分档宽度（USDT），写进 dataVersion；只有 BTC 收逐笔 */
export const FP_BUCKET: Record<string, number> = { BTC: 5 };
export const FP_COINS = Object.keys(FP_BUCKET);
