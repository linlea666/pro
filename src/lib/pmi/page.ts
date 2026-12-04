import { getDb } from "../server/db.ts";
import {
  readRaw,
  readBars,
  readFunding,
  dataHealth,
  rawBackground,
} from "./adapters.ts";
import { computeFrames } from "./features.ts";
import { stateTimeline } from "./state.ts";
import { evidence, reversalWatch } from "./evidence.ts";
import { aggregateBackground } from "./regime.ts";
import { evaluateTrade } from "./research.ts";
import { RULES } from "./rules.ts";
import {
  readState,
  readStates,
  pointOf,
  inputHash,
  dataRevision,
  stateFreshness,
  ENGINE_DAYS,
} from "./states.ts";
import type { Frame, MarketState } from "./types.ts";

export function parseQuery(
  params: URLSearchParams,
  now = Math.floor(Date.now() / 1000),
) {
  if (
    (params.get("coin") ?? "BTC") !== "BTC" ||
    (params.get("tf") ?? "1h") !== "1h"
  )
    throw new Error("unsupported: 仅支持 BTC / 1h");
  const raw = params.get("asOf"),
    asOf = raw == null ? now : Number(raw);
  if (!Number.isSafeInteger(asOf) || asOf < 1483228800 || asOf > now)
    throw new Error("invalid asOf: Unix seconds, no future");
  const days = Number(params.get("days") ?? 7);
  if (![1, 7, 30, 90].includes(days))
    throw new Error("invalid days: 1/7/30/90");
  const points = Number(params.get("limit") ?? 2160);
  if (!Number.isInteger(points) || points < 1 || points > 2160)
    throw new Error("invalid limit: 1..2160");
  const outcome = params.get("outcome") === "1";
  if (params.has("outcome") && !["0", "1"].includes(params.get("outcome")!))
    throw new Error("invalid outcome");
  if (outcome && raw == null)
    throw new Error("outcome requires historical asOf");
  return { asOf, days, points, replay: raw != null, outcome };
}

export type Realtime = {
  price: number | null;
  change24: number | null;
  at: number | null;
  source: string;
  reason: string | null;
};
const NO_REALTIME: Realtime = {
  price: null,
  change24: null,
  at: null,
  source: "binance-futures",
  reason: "即时价格未接入；下方为最后已确认收盘价",
};

const cache = new Map<
  string,
  { at: number; frames: Frame[]; states: MarketState[] }
>();
const ENGINE_CACHE = 2;
/** On-demand engine, only for a replay older than the stored window. Bounded: two windows at most. */
function engine(asOf: number) {
  const point = pointOf(asOf);
  const key = `BTCUSDT/binance-futures/1h/${point}/${RULES.version}/${dataRevision()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit;
  const from = point - ENGINE_DAYS * 86400,
    raw = readRaw(from, point, true),
    frames = computeFrames(raw, from, point),
    states = stateTimeline(frames);
  const value = { at: Date.now(), frames, states };
  cache.set(key, value);
  while (cache.size > ENGINE_CACHE) cache.delete(cache.keys().next().value!);
  return value;
}

function resolve(asOf: number) {
  const stored = readState(asOf);
  if (stored)
    return {
      frame: stored.frame,
      state: stored.state,
      inputHash: stored.inputHash,
      computedAt: stored.computedAt,
      from: "table" as const,
    };
  const { frames, states } = engine(asOf),
    frame = frames.at(-1)!,
    state = states.at(-1)!;
  return {
    frame,
    state,
    inputHash: inputHash(frame),
    computedAt: null,
    from: "computed" as const,
  };
}

export function researchReport(asOf = Math.floor(Date.now() / 1000)) {
  const row = getDb()
    .prepare("SELECT data FROM pmi_reports WHERE id=? AND created_at<=?")
    .get(RULES.researchVersion, asOf) as { data: string } | undefined;
  return row
    ? JSON.parse(row.data)
    : {
        version: RULES.researchVersion,
        verdict: "该时点尚无已生成的独立研究报告 / 待验证",
        rows: [],
        blockers: ["研究报告尚未生成"],
        forwardValidated: false,
      };
}

export function dashboard(asOf: number, includeOutcome = false) {
  const r = resolve(asOf),
    frame = r.frame,
    state = r.state;
  const source = "binance-futures";
  // one read serves both independent price backgrounds
  const recent = readBars("binance-futures", asOf - 40 * 86400, asOf);
  return {
    simulation: false as boolean,
    outcomes: includeOutcome ? afterOutcome(asOf) : null,
    version: RULES.version,
    source,
    symbol: "BTCUSDT",
    asOf,
    confirmedAt: frame.confirmedAt,
    status:
      frame.price == null
        ? "unavailable"
        : frame.missing.length
          ? "partial"
          : "ok",
    state,
    features: frame,
    evidence: evidence(frame, state),
    reversal: {
      long: reversalWatch(frame, 1),
      short: reversalWatch(frame, -1),
    },
    conflicts: state.conflicts,
    missing: frame.missing,
    dataHealth: dataHealth(),
    background: rawBackground(asOf),
    priceContexts: ([4, 24] as const).map((h) =>
      aggregateBackground(recent, asOf, h),
    ),
    researchStatus: {
      version: RULES.researchVersion,
      verdict: researchReport(asOf).verdict,
      forwardValidated: false,
    },
    inputHash: r.inputHash,
    engine: {
      from: r.from,
      computedAt: r.computedAt,
      freshness: stateFreshness(asOf),
    },
    realtime: NO_REALTIME,
    availability: "历史为估算发布延迟；不声称严格实时回放",
  };
}

/**
 * Live price is a separate column and never enters the state: the state only uses closed bars. One cached
 * request per 20 seconds at most, whatever the number of visitors.
 */
let ticker: { at: number; price: number; change24: number | null; received: number } | null =
  null;
export async function realtimePrice(replay: boolean): Promise<Realtime> {
  if (replay)
    return {
      ...NO_REALTIME,
      reason: "历史回放不提供即时价格；下方为该时点最后已确认收盘价",
    };
  if (ticker && Date.now() - ticker.at < 20_000)
    return {
      price: ticker.price,
      change24: ticker.change24,
      at: ticker.received,
      source: "binance-futures",
      reason: null,
    };
  try {
    const response = await fetch(
      "https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT",
      { signal: AbortSignal.timeout(6000), cache: "no-store" },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as {
      lastPrice?: string;
      priceChangePercent?: string;
    };
    const price = Number(body.lastPrice),
      change = Number(body.priceChangePercent);
    if (!Number.isFinite(price) || price <= 0) throw new Error("价格字段异常");
    ticker = {
      at: Date.now(),
      price,
      change24: Number.isFinite(change) ? change : null,
      received: Math.floor(Date.now() / 1000),
    };
    return {
      price: ticker.price,
      change24: ticker.change24,
      at: ticker.received,
      source: "binance-futures",
      reason: null,
    };
  } catch (e) {
    return {
      ...NO_REALTIME,
      reason: `即时价格暂不可用（${(e as Error).message}）；下方为最后已确认收盘价`,
    };
  }
}

export async function dashboardLive(
  asOf: number,
  includeOutcome = false,
  replay = false,
) {
  const body = dashboard(asOf, includeOutcome);
  body.realtime = await realtimePrice(replay);
  return body;
}

export function series(asOf: number, days: number, limit: number) {
  const start = asOf - days * 86400,
    point = pointOf(asOf);
  let expected = 0;
  for (let p = point; p > start; p -= 3600) expected++;
  const stored = readStates(start, asOf);
  const useStored = stored.length === expected;
  const frames = useStored
    ? stored.map((s) => s.frame)
    : engine(asOf).frames;
  const states = useStored
    ? stored.map((s) => s.state)
    : engine(asOf).states;
  const bars = new Map(
    (
      getDb()
        .prepare(
          "SELECT t,o,h,l,c FROM pmi_bars WHERE source='binance-futures' AND t>=? AND t<=? ORDER BY t",
        )
        .all(start - 3600, asOf) as {
        t: number;
        o: number;
        h: number;
        l: number;
        c: number;
      }[]
    ).map((b) => [b.t, b]),
  );
  return frames
    .map((f, i) => ({
      t: f.confirmedAt ?? f.asOf - RULES.delay,
      asOf: f.asOf,
      price: f.price,
      bar: f.confirmedAt ? (bars.get(f.confirmedAt - 3600) ?? null) : null,
      all: f.accounts.all.share?.long ?? null,
      topAccount: f.accounts.topAccount.share?.long ?? null,
      topPosition: f.accounts.topPosition.share?.long ?? null,
      oi: f.oi.value,
      funding: f.funding?.t === f.asOf - RULES.delay ? f.funding.rate : null,
      perp: f.perpFlow?.imbalance ?? null,
      spot: f.spotFlow?.imbalance ?? null,
      state: states[i].primary,
      confirmed: states[i].confirmedReversal,
    }))
    .filter((f) => f.asOf > start && f.asOf <= asOf)
    .slice(-limit);
}
export type Dashboard = ReturnType<typeof dashboard>;
export type SeriesPoint = ReturnType<typeof series>[number];

/** Explicit opt-in only. Future realized paths never enter the state/hash. */
function afterOutcome(asOf: number) {
  // Bars and settlement rates only: the metric rows of this window are not used, and reading them
  // scanned the whole metrics table on every opt-in request.
  const from = asOf - 86400,
    to = Math.min(Math.floor(Date.now() / 1000), asOf + 176 * 3600);
  const bars = new Map(
      readBars("binance-futures", from, to).map((b) => [b.t, b]),
    ),
    funding = readFunding(from, to);
  return RULES.horizons.map((h) => ({
    horizon: h,
    long: evaluateTrade(bars, funding, asOf, h, 1),
    short: evaluateTrade(bars, funding, asOf, h, -1),
  }));
}
