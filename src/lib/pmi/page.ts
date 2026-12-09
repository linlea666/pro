import { getDb } from "../server/db.ts";
import {
  readBars,
  readFunding,
  dataHealth,
  rawBackground,
} from "./adapters.ts";
import { evidence, reversalWatch } from "./evidence.ts";
import { aggregateBackground } from "./regime.ts";
import { evaluateTrade } from "./research.ts";
import { RULES, ENGINE_VERSION } from "./rules.ts";
import {
  readState,
  readPoints,
  latestStateBefore,
  readReplay,
  readLive,
  requestReplay,
  pointOf,
  inputHash,
  stateFreshness,
  stateHash as stateHashOf,
  STATES_DAYS,
  type ReplayStatus,
  type CompactPoint,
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

type Resolved = {
  frame: Frame;
  state: MarketState;
  inputHash: string;
  computedAt: number | null;
  from: "table" | "lagging" | "replay";
  pendingRevision: boolean;
};
/** The point is inside the stored state window, so the hourly job (not a replay child) is the one to wait for. */
const inWindow = (asOf: number, now = Math.floor(Date.now() / 1000)) =>
  pointOf(asOf) > pointOf(now) - STATES_DAYS * 86400;

/**
 * Stored rows only: a request never runs the 460-day engine. Inside the window it is the hourly table (or
 * its newest row before asOf when the job runs behind); older points come from the replay table, which a
 * child process fills on request. Null means nothing is stored yet and `replay` says what was done about it.
 */
function resolve(asOf: number): { hit: Resolved | null; replay: ReplayStatus | null } {
  const stored = readState(asOf);
  if (stored)
    return {
      hit: { ...stored, from: "table", computedAt: stored.computedAt },
      replay: null,
    };
  if (inWindow(asOf)) {
    const lag = latestStateBefore(asOf);
    return {
      hit: lag ? { ...lag, from: "lagging", computedAt: lag.computedAt } : null,
      replay: null,
    };
  }
  const old = readReplay(asOf);
  if (old) {
    // a correction arrived after it was computed: serve it labelled and recompute in the background
    if (old.pendingRevision) requestReplay(asOf);
    return {
      hit: {
        frame: old.frame,
        state: old.state,
        inputHash: inputHash(old.frame),
        computedAt: old.computedAt,
        from: "replay",
        pendingRevision: old.pendingRevision,
      },
      replay: null,
    };
  }
  return { hit: null, replay: requestReplay(asOf) };
}

const REPLAY_TEXT: Record<ReplayStatus, string> = {
  queued: "这个历史时点还没算过，已排进后台计算，通常 1–3 分钟，页面会自动刷新。",
  running: "这个历史时点正在后台计算，通常 1–3 分钟，页面会自动刷新。",
  busy: "后台正在计算其他历史时点，请稍后再试。",
  disabled: "这个环境没有开启历史回放的后台计算。",
};
/** Nothing stored for this point yet: what the page shows instead of running the engine. */
export function pending(asOf: number, replay: ReplayStatus | null) {
  return {
    status: "computing" as const,
    asOf,
    replay,
    retryAfterSec: replay === "busy" ? 60 : 15,
    reason: replay
      ? REPLAY_TEXT[replay]
      : "每小时状态还没有算出这个时点，后台任务每 5 分钟检查一次，请稍后再看。",
    engine: { freshness: stateFreshness() },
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
  const { hit: r, replay } = resolve(asOf);
  if (!r) return pending(asOf, replay);
  const frame = r.frame,
    state = r.state;
  const live = readLive(frame.asOf);
  const source = "binance-futures";
  // one read serves both independent price backgrounds
  const recent = readBars("binance-futures", asOf - 40 * 86400, asOf);
  return {
    status: (frame.price == null
      ? "unavailable"
      : frame.missing.length
        ? "partial"
        : "ok") as "unavailable" | "partial" | "ok",
    simulation: false as boolean,
    outcomes: includeOutcome ? afterOutcome(asOf) : null,
    version: RULES.version,
    engineVersion: ENGINE_VERSION,
    source,
    symbol: "BTCUSDT",
    asOf,
    confirmedAt: frame.confirmedAt,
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
      pendingRevision: r.pendingRevision,
      freshness: stateFreshness(),
    },
    /**
     * What the job decided at the time for this hour (append-only), next to the revised state above. Null
     * when the job was not running on time; `same` says whether a later correction changed the state.
     */
    live: live
      ? {
          decidedAt: live.writtenAt,
          primary: live.state.primary,
          tags: live.state.tags,
          confirmedReversal: live.state.confirmedReversal,
          same: live.stateHash === stateHashOf(state),
        }
      : null,
    realtime: NO_REALTIME,
    availability: "历史为估算发布延迟；不声称严格实时回放",
  };
}

/**
 * Live price is a separate column and never enters the state: the state only uses closed bars. One outbound
 * request per 20 seconds at most, whatever the number of visitors: concurrent requests share the one in
 * flight, and a failure is remembered for the same 20 seconds (1.0.0 retried on every request while the
 * exchange was failing, one 6-second request per visitor).
 */
const TICKER_TTL = 20_000;
let ticker: { at: number; value: Realtime } | null = null;
let inflight: Promise<Realtime> | null = null;
async function fetchTicker(): Promise<Realtime> {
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
    return {
      price,
      change24: Number.isFinite(change) ? change : null,
      at: Math.floor(Date.now() / 1000),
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
export async function realtimePrice(replay: boolean): Promise<Realtime> {
  if (replay)
    return {
      ...NO_REALTIME,
      reason: "历史回放不提供即时价格；下方为该时点最后已确认收盘价",
    };
  if (ticker && Date.now() - ticker.at < TICKER_TTL) return ticker.value;
  inflight ??= fetchTicker().then((value) => {
    ticker = { at: Date.now(), value };
    inflight = null;
    return value;
  });
  return inflight;
}

export async function dashboardLive(
  asOf: number,
  includeOutcome = false,
  replay = false,
) {
  const body = dashboard(asOf, includeOutcome);
  if (body.status === "computing") return body;
  body.realtime = await realtimePrice(replay);
  return body;
}

/**
 * Stored rows only, as dashboard(). Inside the window a job that runs behind gives a shorter series (the
 * page says how far behind); an older point reads the compact series its replay stored.
 */
export function series(asOf: number, days: number, limit: number) {
  const start = asOf - days * 86400;
  let points: CompactPoint[];
  let from: "table" | "replay";
  if (inWindow(asOf)) {
    points = readPoints(start, asOf);
    from = "table";
  } else {
    const old = readReplay(asOf);
    if (!old) return { ...pending(asOf, requestReplay(asOf)), points: [] };
    points = old.series;
    from = "replay";
  }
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
  return {
    status: "ok" as const,
    from,
    points: points
      .filter((p) => p.asOf > start && p.asOf <= asOf)
      .slice(-limit)
      .map((p) => ({
        ...p,
        bar: p.price != null ? (bars.get(p.t - 3600) ?? null) : null,
      })),
  };
}
export type Dashboard = Exclude<ReturnType<typeof dashboard>, { status: "computing" }>;
export type Pending = ReturnType<typeof pending>;
export type SeriesPoint = CompactPoint & {
  bar: { t: number; o: number; h: number; l: number; c: number } | null;
};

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
