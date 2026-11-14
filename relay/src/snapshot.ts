// Snapshot assembly and the send rule (§3.11, §4.2).
import { posKey, type Round } from "./ledger.ts";
import type { Side, UpPosition } from "./upstream.ts";

/** Send even an unchanged snapshot after this long: KOLCue needs two empty snapshots in a row to see "all closed". */
export const RESEND_MS = 90_000;
/** Upstream snapshots refresh about every 60 s; KOLCue is told no less. */
export const MIN_INTERVAL_MS = 60_000;
/** An empty account has no ctime upstream. Its time is estimated as "at least this old", on a one-minute grid. */
export const EMPTY_AGE_MS = 75_000;

export type SnapPosition = {
  position_id: string;
  symbol: string;
  side: Side;
  size: number;
  entry_px: number;
  mark_px: number;
  upl: number;
  lever: number;
  margin_mode: "cross" | "isolated";
  margin: number;
  notional: number;
  opened_ms: number;
};

export type Snapshot = {
  trader_id: string;
  taken_at_ms: number;
  interval_ms: number;
  complete: true;
  equity: number;
  positions: SnapPosition[];
};

export type Sent = { taken_ms: number; sent_ms: number; estimated: boolean };

function round8(x: number): number {
  return Math.round(x * 1e8) / 1e8;
}

export function upl(side: Side, entry: number, mark: number, size: number): number {
  if (!(mark > 0)) return 0;
  return round8(side === "long" ? (mark - entry) * size : (entry - mark) * size);
}

/** Build the snapshot; returns an error string instead when two positions would share a position_id. */
export function buildSnapshot(
  trader: string,
  takenAt: number,
  intervalMs: number,
  equity: number,
  positions: UpPosition[],
  owners: Map<string, Round>,
  mark: (symbol: string) => number,
): Snapshot | string {
  const out: SnapPosition[] = [];
  const ids = new Set<string>();
  for (const p of positions) {
    const r = owners.get(posKey(p.symbol, p.side));
    if (!r) return `持仓 ${p.symbol} ${p.side} 没有对应的仓位轮次`;
    if (ids.has(r.position_id)) return `position_id 重复：${r.position_id}`;
    ids.add(r.position_id);
    const m = mark(p.symbol);
    out.push({
      position_id: r.position_id,
      symbol: p.symbol,
      side: p.side,
      size: p.size,
      entry_px: p.entry_px,
      mark_px: m > 0 ? m : 0,
      upl: upl(p.side, p.entry_px, m, p.size),
      lever: p.lever,
      margin_mode: p.margin_mode,
      margin: p.margin,
      notional: p.notional,
      opened_ms: r.opened_ms,
    });
  }
  return {
    trader_id: trader,
    taken_at_ms: takenAt,
    interval_ms: Math.max(MIN_INTERVAL_MS, intervalMs),
    complete: true,
    equity,
    positions: out,
  };
}

/** Time for an empty account's snapshot: strictly after the last real one, otherwise on a one-minute grid. */
export function emptyTakenAt(prev: Sent | null, fetchedAt: number): number {
  const grid = Math.floor((fetchedAt - EMPTY_AGE_MS) / 60_000) * 60_000;
  if (!prev) return grid;
  return prev.estimated ? Math.max(prev.taken_ms, grid) : Math.max(prev.taken_ms + 1, grid);
}

/** §4.2: newer than the last sent one, or the last one is ≥ 90 s old. An older one is only sent when the last was
 * an estimate (empty account) and this one is a real upstream time (positions appeared). */
export function shouldEmit(prev: Sent | null, takenAt: number, estimated: boolean, now: number): boolean {
  if (!prev) return true;
  if (takenAt > prev.taken_ms) return true;
  if (takenAt === prev.taken_ms) return now - prev.sent_ms >= RESEND_MS;
  return prev.estimated && !estimated;
}
