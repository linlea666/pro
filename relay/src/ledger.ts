// Position rounds (spec §5.1). A round is one (trader, symbol, side) holding from the first opening fill out of a
// flat position until it is flat again; its opened_ms and position_id never change once set.
// Pure functions over a trader's rounds; collector.ts loads and saves them.
import type { Fill, Side, UpClosed, UpPosition } from "./upstream.ts";

/** How a round's opened_ms was found: a fill we saw live, a backwards search of the fills, the earliest opening
 * fill the upstream still lists, or (last resort) the first snapshot that showed it. */
export type RoundSrc = "fill" | "search" | "earliest" | "seen";

export type Round = {
  trader_id: string;
  symbol: string;
  side: Side;
  opened_ms: number;
  position_id: string;
  open: boolean;
  closed_ms: number;
  closed_by: "" | "fill" | "snapshot" | "history";
  /** Tracked size (coins) and when it was last known. */
  size: number;
  peak: number;
  size_ms: number;
  last_open_ms: number;
  last_close_ms: number;
  src: RoundSrc;
};

/** History createTime and the first opening fill differ by 0–1 ms in practice; the spec allows 2 s. */
export const MATCH_MS = 2000;

export function posKey(symbol: string, side: Side): string {
  return `${symbol}|${side}`;
}

export function positionId(trader: string, symbol: string, side: Side, opened: number): string {
  return `${trader}-${symbol}-${side}-${opened}`;
}

export function newRound(trader: string, symbol: string, side: Side, opened: number, size: number, sizeMs: number, src: RoundSrc): Round {
  return {
    trader_id: trader,
    symbol,
    side,
    opened_ms: opened,
    position_id: positionId(trader, symbol, side, opened),
    open: true,
    closed_ms: 0,
    closed_by: "",
    size,
    peak: size,
    size_ms: sizeMs,
    last_open_ms: opened,
    last_close_ms: 0,
    src,
  };
}

/** Whether `remaining` coins left after a fill of `fillSize` means flat (rounding between the snapshot's size and
 * the fills is well under 1% of a fill). */
export function isFlat(remaining: number, fillSize: number, ref: number): boolean {
  return remaining <= Math.max(fillSize * 0.01, ref * 1e-6, 1e-12);
}

export function openRound(rounds: Round[], symbol: string, side: Side): Round | undefined {
  return rounds.find((r) => r.open && r.symbol === symbol && r.side === side);
}

export function latestRound(rounds: Round[], symbol: string, side: Side): Round | undefined {
  let best: Round | undefined;
  for (const r of rounds) if (r.symbol === symbol && r.side === side && (!best || r.opened_ms > best.opened_ms)) best = r;
  return best;
}

/**
 * Apply newly seen fills (any order; sorted oldest first here). Mutates `rounds`, pushing new rounds.
 * Returns the rounds touched. A close with no open round (e.g. the round predates us and was never adopted)
 * is ignored: the next snapshot sorts it out.
 */
export function applyFills(rounds: Round[], trader: string, fills: Fill[]): Set<Round> {
  const touched = new Set<Round>();
  const sorted = [...fills].sort((a, b) => a.ts - b.ts);
  for (const f of sorted) {
    let r = openRound(rounds, f.symbol, f.side);
    if (f.action === "open") {
      if (!r) {
        r = newRound(trader, f.symbol, f.side, f.ts, f.size, f.ts, "fill");
        const dup = rounds.find((x) => x.position_id === r!.position_id);
        if (dup) {
          // the same round seen again (e.g. a history close was premature): reopen it rather than duplicate
          Object.assign(dup, { open: true, closed_ms: 0, closed_by: "", size: f.size, size_ms: f.ts });
          r = dup;
        } else rounds.push(r);
      } else {
        r.size += f.size;
        r.peak = Math.max(r.peak, r.size);
        r.size_ms = Math.max(r.size_ms, f.ts);
        r.last_open_ms = Math.max(r.last_open_ms, f.ts);
      }
      touched.add(r);
    } else if (r) {
      r.size -= f.size;
      r.size_ms = Math.max(r.size_ms, f.ts);
      r.last_close_ms = Math.max(r.last_close_ms, f.ts);
      if (isFlat(r.size, f.size, r.peak)) {
        r.open = false;
        r.size = 0;
        r.closed_ms = f.ts;
        r.closed_by = "fill";
      }
      touched.add(r);
    }
  }
  return touched;
}

export type Reconciled = {
  /** Position key → round that owns it in this snapshot. */
  assigned: Map<string, Round>;
  /** Positions no round owns yet (need a backwards search of the fills). */
  unknown: UpPosition[];
  touched: Set<Round>;
};

/** Match a complete snapshot taken at `atMs` against the rounds (mutates sizes / reopens; does not close). */
export function reconcile(rounds: Round[], positions: UpPosition[], atMs: number): Reconciled {
  const assigned = new Map<string, Round>();
  const unknown: UpPosition[] = [];
  const touched = new Set<Round>();
  for (const p of positions) {
    const k = posKey(p.symbol, p.side);
    const r = openRound(rounds, p.symbol, p.side);
    if (r) {
      assigned.set(k, r);
      if (atMs >= r.size_ms && r.size !== p.size) {
        r.size = p.size;
        r.peak = Math.max(r.peak, p.size);
        r.size_ms = atMs;
        touched.add(r);
      }
      continue;
    }
    const last = latestRound(rounds, p.symbol, p.side);
    if (last && last.closed_by === "fill") {
      if (atMs < last.closed_ms) {
        // the snapshot predates the closing fill: still the same position, which really is closed now
        assigned.set(k, last);
      } else {
        // the snapshot is newer than the fill that looked like a full close, and no new opening fill came:
        // it was not flat after all (rounding / a partial close), so the round goes on
        Object.assign(last, { open: true, closed_ms: 0, closed_by: "", size: p.size, size_ms: atMs });
        last.peak = Math.max(last.peak, p.size);
        assigned.set(k, last);
        touched.add(last);
      }
      continue;
    }
    unknown.push(p);
  }
  return { assigned, unknown, touched };
}

/** Close open rounds a complete snapshot no longer shows, unless they were opened after the snapshot. */
export function closeMissing(rounds: Round[], positions: UpPosition[], atMs: number): Set<Round> {
  const present = new Set(positions.map((p) => posKey(p.symbol, p.side)));
  const touched = new Set<Round>();
  for (const r of rounds) {
    if (!r.open || present.has(posKey(r.symbol, r.side)) || atMs <= r.last_open_ms) continue;
    r.open = false;
    r.size = 0;
    r.closed_by = "snapshot";
    r.closed_ms = r.last_close_ms > r.last_open_ms ? r.last_close_ms : atMs;
    touched.add(r);
  }
  return touched;
}

export type StartResult = { opened_ms: number; src: "search" | "earliest" } | "more" | "none";

/**
 * Where did the round holding `size` coins at `atMs` start? `fillsDesc` are this key's fills, newest first,
 * contiguous from the newest back to the oldest one fetched so far. Walking back, opening fills shrink the holding
 * and closing fills grow it; the opening fill that takes it to zero is the round's first.
 * `boundaryMs`: the previous round of this key ended then, so the start is after it.
 * `exhausted`: the upstream has no older fills. "more" = fetch another page; "none" = cannot tell.
 */
export function findRoundStart(fillsDesc: Fill[], size: number, atMs: number, boundaryMs: number, exhausted: boolean): StartResult {
  let remaining = size;
  let earliest: number | null = null;
  for (const f of fillsDesc) {
    if (f.ts > atMs) continue;
    if (f.ts <= boundaryMs) return earliest !== null ? { opened_ms: earliest, src: "earliest" } : "none";
    if (f.action === "open") {
      earliest = f.ts;
      remaining -= f.size;
      if (isFlat(remaining, f.size, size)) return { opened_ms: f.ts, src: "search" };
    } else remaining += f.size;
  }
  if (exhausted) return earliest !== null ? { opened_ms: earliest, src: "earliest" } : "none";
  return "more";
}

/** The round a history record closes: opened within 2 s of its createTime, or a last-resort round (opened_ms =
 * first sight) that lies inside the record's lifetime (same key cannot overlap, so it is the same holding). */
export function matchClosed(rounds: Round[], rec: UpClosed): Round | undefined {
  let best: Round | undefined;
  let bestGap = Infinity;
  for (const r of rounds) {
    if (r.symbol !== rec.symbol || r.side !== rec.side) continue;
    const gap = Math.abs(r.opened_ms - rec.create_ms);
    if (gap <= MATCH_MS && gap < bestGap) {
      best = r;
      bestGap = gap;
    }
  }
  if (best) return best;
  return rounds.find(
    (r) => r.symbol === rec.symbol && r.side === rec.side && r.src === "seen" && rec.create_ms <= r.opened_ms && r.opened_ms <= rec.utime_ms,
  );
}

export type ClosedRow = {
  position_id: string;
  symbol: string;
  side: Side;
  opened_ms: number;
  closed_ms: number;
  open_px: number;
  close_px: number;
  size: number;
  lever: number;
  margin: number;
  pnl: number;
  full: boolean;
};

export function toClosed(trader: string, rec: UpClosed, round: Round | undefined): ClosedRow {
  const opened = round ? round.opened_ms : rec.create_ms;
  return {
    position_id: round ? round.position_id : positionId(trader, rec.symbol, rec.side, opened),
    symbol: rec.symbol,
    side: rec.side,
    opened_ms: opened,
    closed_ms: rec.utime_ms,
    open_px: rec.open_px,
    close_px: rec.close_px,
    size: rec.open_total,
    lever: rec.lever,
    margin: rec.lever > 0 ? (rec.open_px * rec.open_total) / rec.lever : 0,
    pnl: rec.pnl,
    full: rec.close_total >= rec.open_total * (1 - 1e-9),
  };
}

/** A full close in history ends the matching open round, unless it was added to after that close. */
export function closesRound(round: Round, rec: UpClosed): boolean {
  return round.open && rec.close_total >= rec.open_total * (1 - 1e-9) && rec.utime_ms + 1000 >= round.last_open_ms;
}
