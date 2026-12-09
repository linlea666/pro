import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { getDb } from "../server/db.ts";
import { logger } from "../server/log.ts";
import { raiseAlert } from "../server/alert.ts";
import { readRaw } from "./adapters.ts";
import { syncState } from "./store.ts";
import { computeFrames } from "./features.ts";
import { stateTimeline } from "./state.ts";
import { evidence } from "./evidence.ts";
import { RULES, ENGINE_VERSION, LIVE_MAX_LAG } from "./rules.ts";
import type { Frame, MarketState } from "./types.ts";

const H = 3600;
/**
 * Days of hourly states kept in pmi_states. The engine window is rankDays + STATES_DAYS, so every stored
 * frame has a complete 365-day rank reference inside its own window and never changes when the window
 * slides. Frames older than that would be recomputed differently every hour and are not stored.
 */
export const STATES_DAYS = 95;
export const ENGINE_DAYS = RULES.rankDays + STATES_DAYS;
/** Replays older than the state window, kept for re-reading; the oldest computed ones go first. */
export const REPLAY_KEEP = 60;
/** Days of compact series a replay keeps: the longest window the page asks for. */
export const REPLAY_SERIES_DAYS = 90;

/** The decision point of an asOf: the close of the last full hour plus the publication delay. */
export const pointOf = (asOf: number) =>
  Math.floor((asOf - RULES.delay) / H) * H + RULES.delay;

export const inputHash = (frame: Frame) =>
  createHash("sha256").update(JSON.stringify(frame)).digest("hex");
/** The state carries history the frame does not (S11/S12 candidates), so it is hashed on its own. */
export const stateHash = (state: MarketState) =>
  createHash("sha256").update(JSON.stringify(state)).digest("hex");

export function dataRevision() {
  const row = getDb()
    .prepare("SELECT detail FROM pmi_sync_state WHERE key='data:revision'")
    .get() as { detail: string } | undefined;
  return row?.detail ?? "0";
}
function lastRevisionAt() {
  const row = getDb()
    .prepare("SELECT MAX(received_at) t FROM pmi_revisions")
    .get() as { t: number | null };
  return row.t ?? 0;
}
/** When the hourly job last finished. Rows are only rewritten when their hash changes, so this, not the
 *  per-row time, is what says whether a recorded correction is already reflected. */
function jobAt() {
  const row = getDb()
    .prepare("SELECT updated_at FROM pmi_sync_state WHERE key='states:job'")
    .get() as { updated_at: number } | undefined;
  return row?.updated_at ?? 0;
}
/**
 * A correction was recorded after the job last ran. The stored rows are still served (labelled), never
 * dropped: dropping them sent every request into the 460-day engine until the next job (pmi-btc-1.0.0).
 */
export const revisionPending = () => jobAt() < lastRevisionAt();

export interface StoredState {
  asOf: number;
  frame: Frame;
  state: MarketState;
  inputHash: string;
  dataRevision: string;
  computedAt: number;
  pendingRevision: boolean;
}
type StateRow = {
  as_of: number;
  input_hash: string;
  data_revision: string;
  computed_at: number;
  frame: string;
  state: string;
};
const COLUMNS = "as_of,input_hash,data_revision,computed_at,frame,state";
const parse = (r: StateRow, pendingRevision: boolean): StoredState => ({
  asOf: r.as_of,
  frame: JSON.parse(r.frame) as Frame,
  state: JSON.parse(r.state) as MarketState,
  inputHash: r.input_hash,
  dataRevision: r.data_revision,
  computedAt: r.computed_at,
  pendingRevision,
});

/** One stored hour, or null when the job has not produced it. */
export function readState(asOf: number): StoredState | null {
  const row = getDb()
    .prepare(`SELECT ${COLUMNS} FROM pmi_states WHERE version=? AND as_of=?`)
    .get(ENGINE_VERSION, pointOf(asOf)) as StateRow | undefined;
  return row ? parse(row, revisionPending()) : null;
}

/** The newest stored hour at or before asOf inside the state window, for a job that is running behind. */
export function latestStateBefore(asOf: number): StoredState | null {
  const point = pointOf(asOf);
  const row = getDb()
    .prepare(
      `SELECT ${COLUMNS} FROM pmi_states WHERE version=? AND as_of<=? AND as_of>? ORDER BY as_of DESC LIMIT 1`,
    )
    .get(ENGINE_VERSION, point, point - STATES_DAYS * 86400) as StateRow | undefined;
  return row ? parse(row, revisionPending()) : null;
}

/** Stored hours in (from, to], oldest first. */
export function readStates(from: number, to: number): StoredState[] {
  const pending = revisionPending();
  return (
    getDb()
      .prepare(
        `SELECT ${COLUMNS} FROM pmi_states WHERE version=? AND as_of>? AND as_of<=? ORDER BY as_of`,
      )
      .all(ENGINE_VERSION, from, to) as StateRow[]
  ).map((r) => parse(r, pending));
}

/** The compact chart points of stored hours in (from, to], oldest first, without parsing the frames. */
export function readPoints(from: number, to: number): CompactPoint[] {
  return (
    getDb()
      .prepare(
        "SELECT point FROM pmi_states WHERE version=? AND as_of>? AND as_of<=? AND point IS NOT NULL ORDER BY as_of",
      )
      .all(ENGINE_VERSION, from, to) as { point: string }[]
  ).map((r) => JSON.parse(r.point) as CompactPoint);
}

export interface LiveDecision {
  asOf: number;
  writtenAt: number;
  frame: Frame;
  state: MarketState;
  inputHash: string;
  stateHash: string;
}
/** What the job decided at the time for this hour, or null when it was not running on time. */
export function readLive(asOf: number): LiveDecision | null {
  const row = getDb()
    .prepare(
      "SELECT as_of,written_at,input_hash,state_hash,frame,state FROM pmi_live_decisions WHERE version=? AND as_of=?",
    )
    .get(ENGINE_VERSION, pointOf(asOf)) as
    | {
        as_of: number;
        written_at: number;
        input_hash: string;
        state_hash: string;
        frame: string;
        state: string;
      }
    | undefined;
  return row
    ? {
        asOf: row.as_of,
        writtenAt: row.written_at,
        frame: JSON.parse(row.frame) as Frame,
        state: JSON.parse(row.state) as MarketState,
        inputHash: row.input_hash,
        stateHash: row.state_hash,
      }
    : null;
}

export function stateFreshness(now = Math.floor(Date.now() / 1000)) {
  const d = getDb();
  const row = d
    .prepare(
      "SELECT as_of,computed_at,data_revision,COUNT(*) OVER () rows FROM pmi_states WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(ENGINE_VERSION) as
    | { as_of: number; computed_at: number; data_revision: string; rows: number }
    | undefined;
  const live = d
    .prepare(
      "SELECT MAX(as_of) t, COUNT(*) n FROM pmi_live_decisions WHERE version=?",
    )
    .get(ENGINE_VERSION) as { t: number | null; n: number };
  const point = pointOf(now),
    job = jobAt();
  return {
    version: ENGINE_VERSION,
    rows: row?.rows ?? 0,
    latestAsOf: row?.as_of ?? null,
    latestComputedAt: row?.computed_at ?? null,
    jobAt: job || null,
    ageSec: job ? now - job : null,
    behindHours: row ? Math.max(0, Math.round((point - row.as_of) / H)) : null,
    dataRevision: row?.data_revision ?? null,
    currentRevision: dataRevision(),
    revisionPending: revisionPending(),
    liveRows: live.n,
    liveLatestAsOf: live.t,
    keepDays: STATES_DAYS,
    engineDays: ENGINE_DAYS,
  };
}

/** The whole engine window ending at a decision point. Heavy: only the job and the replay child call it. */
export function computeWindow(point: number) {
  const from = point - ENGINE_DAYS * 86400;
  const raw = readRaw(from, point, true),
    frames = computeFrames(raw, from, point);
  return { frames, states: stateTimeline(frames) };
}

/**
 * Recompute the window and store the stable tail. Returns what was written.
 * `wallClock` is when the job actually runs: the newest hour goes into the append-only live log only when
 * that is within LIVE_MAX_LAG of its decision time, so a catch-up or a backfilled recompute never poses as
 * a decision that was made at the time.
 */
export function computeAndStoreStates(
  now = Math.floor(Date.now() / 1000),
  wallClock = Math.floor(Date.now() / 1000),
) {
  const d = getDb();
  const point = pointOf(now);
  const { frames, states } = computeWindow(point);
  const revision = dataRevision(),
    computedAt = wallClock;
  const first = frames.findIndex((f) => f.asOf > point - STATES_DAYS * 86400);
  const ins = d.prepare(
    "INSERT INTO pmi_states VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(version,as_of) DO UPDATE SET confirmed_at=excluded.confirmed_at,primary_state=excluded.primary_state,input_hash=excluded.input_hash,data_revision=excluded.data_revision,computed_at=excluded.computed_at,frame=excluded.frame,state=excluded.state,state_hash=excluded.state_hash,point=excluded.point WHERE pmi_states.input_hash!=excluded.input_hash OR pmi_states.state_hash IS NOT excluded.state_hash",
  );
  const written = d.transaction(() => {
    let n = 0;
    for (let i = Math.max(0, first); i < frames.length; i++) {
      const f = frames[i],
        s = states[i];
      n += ins.run(
        ENGINE_VERSION,
        f.asOf,
        f.confirmedAt,
        s.primary,
        inputHash(f),
        revision,
        computedAt,
        JSON.stringify(f),
        JSON.stringify(s),
        stateHash(s),
        JSON.stringify(seriesPoint(f, s)),
      ).changes;
    }
    d.prepare("DELETE FROM pmi_states WHERE as_of < ? OR version != ?").run(
      point - (STATES_DAYS + 2) * 86400,
      ENGINE_VERSION,
    );
    return n;
  })();
  const last = frames.at(-1);
  const lag = wallClock - point;
  let live = false;
  if (last && last.asOf === point && lag >= 0 && lag <= LIVE_MAX_LAG) {
    const s = states.at(-1)!;
    live =
      d
        .prepare(
          "INSERT OR IGNORE INTO pmi_live_decisions VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          ENGINE_VERSION,
          point,
          wallClock,
          inputHash(last),
          stateHash(s),
          revision,
          JSON.stringify(last),
          JSON.stringify(s),
          JSON.stringify(evidence(last, s)),
        ).changes === 1;
  }
  const summary = {
    point,
    frames: frames.length,
    stored: frames.length - Math.max(0, first),
    written,
    live,
    lagSec: lag,
    revision,
    computedAt,
  };
  syncState("states:job", "ok", summary);
  return summary;
}

/** Due when the newest closed hour is missing, the job is older than an hour, or an input was corrected since. */
export function stateJobDue(now = Math.floor(Date.now() / 1000)) {
  const row = getDb()
    .prepare(
      "SELECT as_of FROM pmi_states WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(ENGINE_VERSION) as { as_of: number } | undefined;
  if (!row || row.as_of < pointOf(now)) return true;
  const job = jobAt();
  if (!job || now - job > H) return true;
  return job < lastRevisionAt();
}

/** One point of the page's linked charts, from a frame and its state; the bar is joined at read time. */
export function seriesPoint(f: Frame, s: MarketState) {
  return {
    t: f.confirmedAt ?? f.asOf - RULES.delay,
    asOf: f.asOf,
    price: f.price,
    all: f.accounts.all.share?.long ?? null,
    topAccount: f.accounts.topAccount.share?.long ?? null,
    topPosition: f.accounts.topPosition.share?.long ?? null,
    oi: f.oi.value,
    funding: f.funding?.t === f.asOf - RULES.delay ? f.funding.rate : null,
    perp: f.perpFlow?.imbalance ?? null,
    spot: f.spotFlow?.imbalance ?? null,
    state: s.primary,
    confirmed: s.confirmedReversal,
    /** Direction of each V2 dimension (null = nothing stands out, "?" = no reading), for the event timeline. */
    dirs: Object.fromEntries(
      (s.v2?.dims ?? []).map((d) => [d.key, d.quality === "missing" ? "?" : d.direction]),
    ) as Record<string, string | null>,
  };
}
export type CompactPoint = ReturnType<typeof seriesPoint>;

export interface StoredReplay {
  asOf: number;
  computedAt: number;
  frame: Frame;
  state: MarketState;
  series: CompactPoint[];
  pendingRevision: boolean;
}
/** A replay computed earlier by the child process, flagged when a correction arrived after it. */
export function readReplay(asOf: number): StoredReplay | null {
  const row = getDb()
    .prepare(
      "SELECT as_of,computed_at,frame,state,series FROM pmi_states_replay WHERE version=? AND as_of=?",
    )
    .get(ENGINE_VERSION, pointOf(asOf)) as
    | { as_of: number; computed_at: number; frame: string; state: string; series: string }
    | undefined;
  return row
    ? {
        asOf: row.as_of,
        computedAt: row.computed_at,
        frame: JSON.parse(row.frame) as Frame,
        state: JSON.parse(row.state) as MarketState,
        series: JSON.parse(row.series) as CompactPoint[],
        pendingRevision: row.computed_at < lastRevisionAt(),
      }
    : null;
}

/** Compute one replay point and keep it. Heavy: the replay child process runs this, never a request. */
export function computeAndStoreReplay(asOf: number) {
  const point = pointOf(asOf);
  const { frames, states } = computeWindow(point);
  const last = frames.at(-1);
  if (!last || last.asOf !== point) return false;
  const from = point - REPLAY_SERIES_DAYS * 86400;
  const series = frames.flatMap((f, i) =>
    f.asOf > from ? [seriesPoint(f, states[i])] : [],
  );
  const d = getDb();
  d.transaction(() => {
    d.prepare(
      "INSERT OR REPLACE INTO pmi_states_replay VALUES (?,?,?,?,?,?)",
    ).run(
      ENGINE_VERSION,
      point,
      Math.floor(Date.now() / 1000),
      JSON.stringify(last),
      JSON.stringify(states.at(-1)),
      JSON.stringify(series),
    );
    d.prepare(
      "DELETE FROM pmi_states_replay WHERE version!=? OR as_of NOT IN (SELECT as_of FROM pmi_states_replay WHERE version=? ORDER BY computed_at DESC LIMIT ?)",
    ).run(ENGINE_VERSION, ENGINE_VERSION, REPLAY_KEEP);
  })();
  return true;
}

const STATE_HEAP_MB = 512;
const STATE_TIMEOUT_MS = 20 * 60_000;

/**
 * Runs in a child process with its own heap: the window is 460 days of raw rows and the production box has
 * 1.6 GB in total, most of it already used by the web process.
 */
function runChild(job: string[], label: string): Promise<boolean> {
  const cli = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "cli.ts");
  const args = [
    `--max-old-space-size=${STATE_HEAP_MB}`,
    "--no-warnings",
    "--experimental-strip-types",
    cli,
    ...job,
  ];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), STATE_TIMEOUT_MS);
    const fail = (ctx: Record<string, unknown>) => {
      const detail = { ...ctx, 任务: job.join(" "), 用时秒: Math.round((Date.now() - t0) / 1000) };
      logger.error("engine", `${label}失败`, detail);
      raiseAlert("job", `${label}没有算完`, detail);
    };
    child.on("error", (e) => {
      clearTimeout(timer);
      fail({ 错误: e.message });
      resolve(false);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail({ 退出码: code, 信号: signal });
      resolve(code === 0);
    });
  });
}

export function runStateJob(): Promise<void> {
  return runChild(["pmi-job"], "PMI 每小时状态").then(() => undefined);
}

/** At most this many distinct replay points wait; more requests are told to come back later. */
export const REPLAY_QUEUE = 3;
const replay = globalThis as typeof globalThis & {
  __pmiReplayQueue?: number[];
  __pmiReplayBusy?: number | null;
};
export type ReplayStatus = "queued" | "running" | "busy" | "disabled";
/**
 * Ask the child process for one replay point. One child at a time, a short queue of distinct points, and
 * no work at all when PMI_REPLAY=0 (tests, read-only previews).
 */
export function requestReplay(asOf: number): ReplayStatus {
  if (process.env.PMI_REPLAY === "0") return "disabled";
  const point = pointOf(asOf);
  const queue = (replay.__pmiReplayQueue ??= []);
  if (replay.__pmiReplayBusy === point) return "running";
  if (queue.includes(point)) return "queued";
  if (queue.length >= REPLAY_QUEUE) return "busy";
  queue.push(point);
  if (replay.__pmiReplayBusy == null) void drainReplays();
  return "queued";
}
async function drainReplays() {
  const queue = (replay.__pmiReplayQueue ??= []);
  for (let next = queue.shift(); next != null; next = queue.shift()) {
    replay.__pmiReplayBusy = next;
    try {
      await runChild(["pmi-replay", String(next)], "PMI 历史回放");
    } finally {
      replay.__pmiReplayBusy = null;
    }
  }
}
