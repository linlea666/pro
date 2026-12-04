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
import { RULES } from "./rules.ts";
import type { Frame, MarketState } from "./types.ts";

const H = 3600;
/**
 * Days of hourly states kept in pmi_states. The engine window is rankDays + STATES_DAYS, so every stored
 * frame has a complete 365-day rank reference inside its own window and never changes when the window
 * slides. Frames older than that would be recomputed differently every hour and are not stored.
 */
export const STATES_DAYS = 95;
export const ENGINE_DAYS = RULES.rankDays + STATES_DAYS;

/** The decision point of an asOf: the close of the last full hour plus the publication delay. */
export const pointOf = (asOf: number) =>
  Math.floor((asOf - RULES.delay) / H) * H + RULES.delay;

export const inputHash = (frame: Frame) =>
  createHash("sha256").update(JSON.stringify(frame)).digest("hex");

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
const staleByRevision = () => jobAt() < lastRevisionAt();

export interface StoredState {
  asOf: number;
  frame: Frame;
  state: MarketState;
  inputHash: string;
  dataRevision: string;
  computedAt: number;
}

/** One stored hour, or null when the job has not produced it (or a recorded correction touched its inputs). */
export function readState(asOf: number): StoredState | null {
  const point = pointOf(asOf);
  const row = getDb()
    .prepare(
      "SELECT as_of,input_hash,data_revision,computed_at,frame,state FROM pmi_states WHERE version=? AND as_of=?",
    )
    .get(RULES.version, point) as
    | {
        as_of: number;
        input_hash: string;
        data_revision: string;
        computed_at: number;
        frame: string;
        state: string;
      }
    | undefined;
  if (!row || staleByRevision()) return null;
  return {
    asOf: row.as_of,
    frame: JSON.parse(row.frame) as Frame,
    state: JSON.parse(row.state) as MarketState,
    inputHash: row.input_hash,
    dataRevision: row.data_revision,
    computedAt: row.computed_at,
  };
}

/** Stored hours in (from, to], oldest first. */
export function readStates(from: number, to: number): StoredState[] {
  const rows = getDb()
    .prepare(
      "SELECT as_of,input_hash,data_revision,computed_at,frame,state FROM pmi_states WHERE version=? AND as_of>? AND as_of<=? ORDER BY as_of",
    )
    .all(RULES.version, from, to) as {
    as_of: number;
    input_hash: string;
    data_revision: string;
    computed_at: number;
    frame: string;
    state: string;
  }[];
  if (staleByRevision()) return [];
  return rows
    .map((r) => ({
      asOf: r.as_of,
      frame: JSON.parse(r.frame) as Frame,
      state: JSON.parse(r.state) as MarketState,
      inputHash: r.input_hash,
      dataRevision: r.data_revision,
      computedAt: r.computed_at,
    }));
}

export function stateFreshness(now = Math.floor(Date.now() / 1000)) {
  const row = getDb()
    .prepare(
      "SELECT as_of,computed_at,data_revision,COUNT(*) OVER () rows FROM pmi_states WHERE version=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(RULES.version) as
    | { as_of: number; computed_at: number; data_revision: string; rows: number }
    | undefined;
  const point = pointOf(now),
    job = jobAt();
  return {
    version: RULES.version,
    rows: row?.rows ?? 0,
    latestAsOf: row?.as_of ?? null,
    latestComputedAt: row?.computed_at ?? null,
    jobAt: job || null,
    ageSec: job ? now - job : null,
    behindHours: row ? Math.max(0, Math.round((point - row.as_of) / H)) : null,
    dataRevision: row?.data_revision ?? null,
    currentRevision: dataRevision(),
    keepDays: STATES_DAYS,
    engineDays: ENGINE_DAYS,
  };
}

/** Recompute the window and store the stable tail. Returns what was written. */
export function computeAndStoreStates(now = Math.floor(Date.now() / 1000)) {
  const d = getDb();
  const point = pointOf(now),
    from = point - ENGINE_DAYS * 86400;
  const raw = readRaw(from, point, true),
    frames = computeFrames(raw, from, point),
    states = stateTimeline(frames);
  const revision = dataRevision(),
    computedAt = Math.floor(Date.now() / 1000);
  const first = frames.findIndex((f) => f.asOf > point - STATES_DAYS * 86400);
  const ins = d.prepare(
    "INSERT INTO pmi_states VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(version,as_of) DO UPDATE SET confirmed_at=excluded.confirmed_at,primary_state=excluded.primary_state,input_hash=excluded.input_hash,data_revision=excluded.data_revision,computed_at=excluded.computed_at,frame=excluded.frame,state=excluded.state WHERE pmi_states.input_hash!=excluded.input_hash",
  );
  const written = d.transaction(() => {
    let n = 0;
    for (let i = Math.max(0, first); i < frames.length; i++) {
      const f = frames[i],
        s = states[i];
      n += ins.run(
        RULES.version,
        f.asOf,
        f.confirmedAt,
        s.primary,
        inputHash(f),
        revision,
        computedAt,
        JSON.stringify(f),
        JSON.stringify(s),
      ).changes;
    }
    d.prepare("DELETE FROM pmi_states WHERE as_of < ?").run(
      point - (STATES_DAYS + 2) * 86400,
    );
    return n;
  })();
  const summary = {
    point,
    frames: frames.length,
    stored: frames.length - Math.max(0, first),
    written,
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
    .get(RULES.version) as { as_of: number } | undefined;
  if (!row || row.as_of < pointOf(now)) return true;
  const job = jobAt();
  if (!job || now - job > H) return true;
  return job < lastRevisionAt();
}

const STATE_HEAP_MB = 512;
const STATE_TIMEOUT_MS = 20 * 60_000;

/**
 * Runs in a child process with its own heap: the window is 460 days of raw rows and the production box has
 * 1.6 GB in total, most of it already used by the web process.
 */
export function runStateJob(): Promise<void> {
  const cli = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "cli.ts");
  const args = [
    `--max-old-space-size=${STATE_HEAP_MB}`,
    "--no-warnings",
    "--experimental-strip-types",
    cli,
    "pmi-job",
  ];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), STATE_TIMEOUT_MS);
    const fail = (ctx: Record<string, unknown>) => {
      const detail = { ...ctx, 用时秒: Math.round((Date.now() - t0) / 1000) };
      logger.error("engine", "PMI 状态计算失败", detail);
      raiseAlert("job", "PMI 每小时状态没有算完", detail);
    };
    child.on("error", (e) => {
      clearTimeout(timer);
      fail({ 错误: e.message });
      resolve();
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail({ 退出码: code, 信号: signal });
      resolve();
    });
  });
}
