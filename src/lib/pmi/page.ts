import { createHash } from "node:crypto";
import { getDb } from "../server/db.ts";
import { readRaw, dataHealth, rawBackground } from "./adapters.ts";
import { computeFrames } from "./features.ts";
import { stateTimeline } from "./state.ts";
import { evidence } from "./evidence.ts";
import { aggregateBackground } from "./regime.ts";
import { RULES } from "./rules.ts";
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
  return { asOf, days, points, replay: raw != null };
}
const cache = new Map<
  string,
  { at: number; frames: Frame[]; states: MarketState[] }
>();
function dataRevision() {
  return JSON.stringify(
    getDb()
      .prepare("SELECT MAX(updated_at) t,COUNT(*) n FROM pmi_sync_state")
      .get(),
  );
}
function engine(asOf: number) {
  const point = Math.floor((asOf - RULES.delay) / 3600) * 3600 + RULES.delay;
  const key = `BTCUSDT/binance-futures/1h/${point}/${RULES.version}/${dataRevision()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit;
  const from = point - 400 * 86400,
    raw = readRaw(from, point),
    frames = computeFrames(raw, from, point),
    states = stateTimeline(frames);
  const value = { at: Date.now(), frames, states };
  cache.set(key, value);
  while (cache.size > 2) cache.delete(cache.keys().next().value!);
  return value;
}
export function researchReport() {
  const row = getDb()
    .prepare("SELECT data FROM pmi_reports WHERE id=?")
    .get(RULES.researchVersion) as { data: string } | undefined;
  return row
    ? JSON.parse(row.data)
    : {
        version: RULES.researchVersion,
        verdict: "样本不足 / 待验证；尚未生成独立报告",
        rows: [],
        blockers: ["研究报告尚未生成"],
        forwardValidated: false,
      };
}
export function dashboard(asOf: number) {
  const { frames, states } = engine(asOf),
    frame = frames.at(-1)!,
    state = states.at(-1)!;
  const source = "binance-futures";
  return {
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
    evidence: evidence(frame),
    conflicts: state.conflicts,
    missing: frame.missing,
    dataHealth: dataHealth(),
    background: rawBackground(asOf),
    priceContexts: ([4, 24] as const).map((h) =>
      aggregateBackground(readRaw(asOf - 40 * 86400, asOf).perp, asOf, h),
    ),
    researchStatus: {
      version: RULES.researchVersion,
      verdict: researchReport().verdict,
      forwardValidated: false,
    },
    inputHash: createHash("sha256").update(JSON.stringify(frame)).digest("hex"),
    realtime: { price: null, reason: "即时价格未接入；下方为最后已确认收盘价" },
    availability: "历史为估算发布延迟；不声称严格实时回放",
  };
}
export function series(asOf: number, days: number, limit: number) {
  const { frames, states } = engine(asOf);
  const start = asOf - days * 86400;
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
    }))
    .filter((f) => f.asOf > start && f.asOf <= asOf)
    .slice(-limit);
}
export type Dashboard = ReturnType<typeof dashboard>;
export type SeriesPoint = ReturnType<typeof series>[number];
