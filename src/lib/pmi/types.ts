export type Source = "binance-futures" | "binance-spot";
export type Reason =
  | "missing"
  | "stale"
  | "invalid"
  | "unsupported"
  | "sourceMismatch"
  | "insufficientHistory";
export type Metric =
  | "allRatio"
  | "topAccountRatio"
  | "topPositionRatio"
  | "oi"
  | "oiUsd"
  | "takerRatio";
export type Origin = "archive" | "rest";
export interface Observation {
  source: Source;
  symbol: "BTCUSDT";
  metric: Metric;
  period: number;
  t: number;
  availableAt: number;
  value: number;
  long?: number | null;
  short?: number | null;
  origin: Origin;
  availability: "estimated" | "received";
  quality: "valid" | "partial" | "invalid";
  rawRef: string;
}
export interface Bar {
  source: Source;
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  tbv: number | null;
  availableAt: number;
  availability: "estimated" | "received";
  rawRef: string;
}
export interface Funding {
  t: number;
  rate: number;
  intervalHours: number | null;
  availableAt: number;
  availability: "estimated" | "received";
  rawRef: string;
}
export interface RawInput {
  metrics: Observation[];
  perp: Bar[];
  spot: Bar[];
  funding: Funding[];
}
export interface Rank {
  value: number | null;
  n: number;
  spanHours: number;
  coverage: number;
  /** Median of the same past-only reference window (display reference for the rank). */
  median: number | null;
}
export interface Share {
  long: number;
  short: number;
  ratio: number | null;
}
export interface Flow {
  buyShare: number;
  delta: number;
  imbalance: number;
  volume: number;
}
export interface Account {
  share: Share | null;
  change24: number | null;
  change168: number | null;
  rank: Rank;
  at: number | null;
  availableAt: number | null;
  origin: Origin | null;
}
export type Background = "up" | "down" | "range" | "mixed" | "unknown";
/** Pure description of the OI x price combination. Never infers which side opened. */
export type Quadrant =
  | "priceUpOiUp"
  | "priceUpOiDown"
  | "priceDownOiUp"
  | "priceDownOiDown"
  | null;
export interface Frame {
  asOf: number;
  confirmedAt: number | null;
  price: number | null;
  background: Background;
  local: "up" | "down" | "flat" | "unknown";
  sigma: number | null;
  z4: number | null;
  z24: number | null;
  z168: number | null;
  accounts: { all: Account; topAccount: Account; topPosition: Account };
  divergence: {
    d1: number | null;
    d2: number | null;
    d: number | null;
    pp: number | null;
  };
  oi: {
    value: number | null;
    before24: number | null;
    change4: number | null;
    change24: number | null;
    change168: number | null;
    rank: Rank;
    at: number | null;
    origin: Origin | null;
  };
  perpFlow: Flow | null;
  spotFlow: Flow | null;
  perpRank: Rank;
  spotRank: Rank;
  funding:
    | (Funding & {
        f8: number | null;
        cost: number;
        daily: number | null;
        rank: Rank;
      })
    | null;
  sweepLow: boolean | null;
  sweepHigh: boolean | null;
  /** Low of the bar that swept the previous 7-day low (only when sweepLow is true). */
  sweepLowLevel: number | null;
  /** High of the bar that swept the previous 7-day high (only when sweepHigh is true). */
  sweepHighLevel: number | null;
  breakUp: boolean | null;
  breakDown: boolean | null;
  recentDown: boolean;
  recentUp: boolean;
  crowdHours: number;
  quadrant: Quadrant;
  missing: { feature: string; reason: Reason }[];
}
export type StateId =
  | "S00"
  | "S01"
  | "S02"
  | "S03"
  | "S04"
  | "S05"
  | "S06"
  | "S07"
  | "S08"
  | "S09"
  | "S10"
  | "S11"
  | "S12";
export interface Evidence {
  ruleId: string;
  state: "support" | "against" | "neutral" | "unknown";
  feature: string;
  value: number | null;
  unit: string;
  window: string;
  threshold: string;
  source: string;
  observedAt: number | null;
  availableAt: number | null;
  quality: string;
  explanation: string;
}
export type ReversalSide = "support" | "against" | "unknown" | "notApplicable";
export interface ReversalItem {
  id: string;
  label: string;
  plain: string;
  side: ReversalSide;
  detail: string;
}
/**
 * One S11 (lower) or S12 (upper) reversal candidate as an event (CONFIRM 1.2.0). `status` is its standing at
 * this frame; a candidate that ended on this frame is still shown once, with the reason it ended.
 */
export interface Candidate {
  id: string;
  side: "lower" | "upper";
  createdAt: number;
  expiresAt: number;
  /** Close beyond which it is invalidated: the lower of the creating close and its sweep low (mirrored above). */
  level: number;
  status: "active" | "confirmed" | "invalidated" | "expired";
  confirmedAt: number | null;
  endedAt: number | null;
}
export interface MarketState {
  primary: StateId | "unknown" | "conflict";
  tags: StateId[];
  confirmedReversal: boolean;
  /** Absent on states stored before CONFIRM 1.2.0. */
  candidates?: { lower: Candidate | null; upper: Candidate | null };
  /** V2 dimensions and families (pmi-v2); absent on states stored before it. */
  v2?: import("./v2.ts").V2State;
  accountCrowding: string;
  positioningDivergence: string;
  oiCycle: string;
  priceResponse: string;
  spotFlow: string;
  conflicts: string[];
  invalidation: string[];
  nextObservations: string[];
}
