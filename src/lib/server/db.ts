import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { env } from "./env.ts";

/**
 * Single SQLite database (WAL). Migrations are append-only: add a new entry
 * to MIGRATIONS, never edit an old one. `PRAGMA user_version` tracks progress.
 */

const MIGRATIONS: string[] = [
  // 1: core tables
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    msg TEXT NOT NULL,
    trace TEXT,
    duration_ms INTEGER,
    ctx TEXT
  );
  CREATE INDEX logs_ts ON logs(ts);
  CREATE INDEX logs_cat_ts ON logs(category, ts);
  CREATE INDEX logs_level_ts ON logs(level, ts);
  CREATE INDEX logs_trace ON logs(trace);
  `,
  // 2: engine parameter versions (only overrides of the code defaults are stored)
  `
  CREATE TABLE params_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    author TEXT NOT NULL,
    note TEXT,
    data TEXT NOT NULL
  );
  `,
  // 3: AI interpretations (one per coin/timeframe/bar) and daily usage
  `
  CREATE TABLE ai_cache (
    key TEXT PRIMARY KEY,
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    bar_t INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    model TEXT NOT NULL,
    content TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    duration_ms INTEGER
  );
  CREATE INDEX ai_cache_coin_tf ON ai_cache(coin, tf, created_at);
  CREATE TABLE ai_usage (
    day TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0
  );
  `,
  // 4: local candle history, so refreshes only fetch the newest bars
  `
  CREATE TABLE klines (
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    t INTEGER NOT NULL,
    o REAL NOT NULL,
    h REAL NOT NULL,
    l REAL NOT NULL,
    c REAL NOT NULL,
    v REAL NOT NULL,
    PRIMARY KEY (coin, tf, t)
  ) WITHOUT ROWID;
  `,
  // 5: stop-loss calibration per coin/timeframe, and the traffic light's own track record
  `
  CREATE TABLE risk_calib (
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    probe TEXT NOT NULL,
    noise TEXT NOT NULL,
    horizon INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (coin, tf)
  ) WITHOUT ROWID;
  CREATE TABLE scorecard_points (
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    t INTEGER NOT NULL,
    light TEXT NOT NULL,
    score INTEGER NOT NULL,
    close_pct REAL NOT NULL,
    atr_pct REAL NOT NULL,
    PRIMARY KEY (coin, tf, t)
  ) WITHOUT ROWID;
  `,
  // 6: candles stored per data source, so one series never mixes exchanges. The old
  // klines table stays (emptied) so a release rolled back without its database still runs.
  `
  CREATE TABLE candles (
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    source TEXT NOT NULL,
    t INTEGER NOT NULL,
    o REAL NOT NULL,
    h REAL NOT NULL,
    l REAL NOT NULL,
    c REAL NOT NULL,
    v REAL NOT NULL,
    PRIMARY KEY (coin, tf, source, t)
  ) WITHOUT ROWID;
  INSERT INTO candles SELECT coin, tf, 'binance-spot', t, o, h, l, c, v FROM klines;
  DELETE FROM klines;
  `,
  // 7: perpetual-contract data: funding rate history and hourly open interest
  `
  CREATE TABLE funding_rates (
    coin TEXT NOT NULL,
    source TEXT NOT NULL,
    t INTEGER NOT NULL,
    rate REAL NOT NULL,
    mark_price REAL,
    PRIMARY KEY (coin, source, t)
  ) WITHOUT ROWID;
  CREATE TABLE open_interest (
    coin TEXT NOT NULL,
    source TEXT NOT NULL,
    t INTEGER NOT NULL,
    oi REAL NOT NULL,
    oi_value REAL,
    PRIMARY KEY (coin, source, t)
  ) WITHOUT ROWID;
  `,
  // 8: anonymous product events: a random visitor ID kept in the browser, the event name, the page, the time; no IP
  `
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    vid TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL
  );
  CREATE INDEX events_name_ts ON events(name, ts);
  CREATE INDEX events_vid_ts ON events(vid, ts);
  `,
  // 9: research reports (the whole report as JSON; the admin page and future pages read from here)
  `
  CREATE TABLE research_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    params_version INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX research_reports_kind ON research_reports(kind, id);
  `,
  // 10: taker buy volume per bar (Binance reports it; OKX does not, so it stays empty there).
  // A nullable column: an older release rolled back onto this database keeps working.
  `
  ALTER TABLE candles ADD COLUMN tbv REAL;
  `,
  // 11: the coins shown on the site (admin can add or hide one); filled with the built-in ten on first read.
  // An older release rolled back onto this database ignores it and shows its own list.
  `
  CREATE TABLE coins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    intro TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    listed_at INTEGER
  );
  `,
  // 12: daily spot valuation inputs for the long-term accumulation page: price, supply and MVRV from
  // Coin Metrics, the crypto-wide Fear & Greed index from alternative.me (stored on the BTC rows); day is UTC
  `
  CREATE TABLE spot_daily (
    asset TEXT NOT NULL,
    day TEXT NOT NULL,
    price REAL,
    supply REAL,
    mvrv REAL,
    fng INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (asset, day)
  ) WITHOUT ROWID;
  `,
  // 13: the ETF 买盘 page: US spot BTC ETF daily net flows (TFTC, first published value kept apart from revisions),
  // and the Coinbase / Binance / USDT prices behind the premarket premium, hourly (history) and per minute (live)
  `
  CREATE TABLE etf_flows (
    day TEXT PRIMARY KEY,
    flow REAL NOT NULL,
    first_flow REAL NOT NULL,
    aum REAL,
    per_etf TEXT,
    first_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE premium_hourly (
    t INTEGER PRIMARY KEY,
    cb REAL,
    bn REAL,
    usdt REAL
  ) WITHOUT ROWID;
  CREATE TABLE premium_minute (
    t INTEGER PRIMARY KEY,
    cb REAL NOT NULL,
    bn REAL NOT NULL,
    usdt REAL NOT NULL
  ) WITHOUT ROWID;
  `,
  // 14: 震荡智能 V4.0 (量化指标). Footprint = real taker trades (Binance aggTrades) summed per 5-minute bar and price
  // bucket; the range engine's checkpoints, append-only events, finished boxes, recent snapshots and backtests.
  // New tables only: an older release rolled back onto this database ignores them (docs/RANGE.md has the DROP lines).
  `
  CREATE TABLE footprint_bars (
    coin TEXT NOT NULL,
    source TEXT NOT NULL,
    t INTEGER NOT NULL,
    first_id INTEGER,
    last_id INTEGER,
    n INTEGER NOT NULL,
    buy REAL NOT NULL,
    sell REAL NOT NULL,
    gaps INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    reason TEXT,
    origin TEXT NOT NULL,
    available_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (coin, source, t)
  ) WITHOUT ROWID;
  CREATE TABLE footprint_rows (
    coin TEXT NOT NULL,
    source TEXT NOT NULL,
    t INTEGER NOT NULL,
    bucket INTEGER NOT NULL,
    buy REAL NOT NULL,
    sell REAL NOT NULL,
    PRIMARY KEY (coin, source, t, bucket)
  ) WITHOUT ROWID;
  CREATE TABLE range_state (
    lineage TEXT PRIMARY KEY,
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    config TEXT NOT NULL,
    data_version TEXT NOT NULL,
    anchor_t INTEGER NOT NULL,
    last_t INTEGER NOT NULL,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE range_checkpoints (
    lineage TEXT NOT NULL,
    t INTEGER NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (lineage, t)
  ) WITHOUT ROWID;
  CREATE TABLE range_events (
    lineage TEXT NOT NULL,
    box_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    t INTEGER NOT NULL,
    type TEXT NOT NULL,
    model TEXT,
    dir INTEGER,
    price REAL NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (lineage, box_id, seq)
  ) WITHOUT ROWID;
  CREATE INDEX range_events_t ON range_events(lineage, t);
  CREATE TABLE range_boxes (
    lineage TEXT NOT NULL,
    box_id INTEGER NOT NULL,
    start_t INTEGER NOT NULL,
    hi REAL NOT NULL,
    lo REAL NOT NULL,
    end_t INTEGER,
    end_dir INTEGER,
    data TEXT NOT NULL,
    PRIMARY KEY (lineage, box_id)
  ) WITHOUT ROWID;
  CREATE TABLE range_snapshots (
    lineage TEXT NOT NULL,
    t INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (lineage, t)
  ) WITHOUT ROWID;
  CREATE TABLE range_backtests (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    params TEXT NOT NULL,
    report TEXT,
    error TEXT
  );
  CREATE TABLE range_backtest_trades (
    run_id TEXT NOT NULL,
    k INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (run_id, k)
  ) WITHOUT ROWID;
  `,
  // 15: independent BTC PMI provenance, raw history and immutable event/research records.
  `
  CREATE TABLE pmi_metrics (
    source TEXT NOT NULL, symbol TEXT NOT NULL CHECK(symbol='BTCUSDT'), metric TEXT NOT NULL,
    period_sec INTEGER NOT NULL, observed_at INTEGER NOT NULL, available_at INTEGER NOT NULL,
    ingested_at INTEGER NOT NULL, value REAL NOT NULL, long_share REAL, short_share REAL,
    unit TEXT NOT NULL, origin TEXT NOT NULL, quality TEXT NOT NULL, availability TEXT NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 1, raw_ref TEXT NOT NULL,
    PRIMARY KEY(source,symbol,metric,period_sec,observed_at,origin)
  ) WITHOUT ROWID;
  CREATE INDEX pmi_metrics_time ON pmi_metrics(observed_at,metric);
  CREATE TABLE pmi_bars (
    source TEXT NOT NULL, symbol TEXT NOT NULL CHECK(symbol='BTCUSDT'), period_sec INTEGER NOT NULL,
    t INTEGER NOT NULL, o REAL NOT NULL,h REAL NOT NULL,l REAL NOT NULL,c REAL NOT NULL,
    v REAL NOT NULL,tbv REAL,available_at INTEGER NOT NULL,availability TEXT NOT NULL,
    raw_ref TEXT NOT NULL, PRIMARY KEY(source,symbol,period_sec,t)
  ) WITHOUT ROWID;
  CREATE TABLE pmi_funding (
    t INTEGER PRIMARY KEY, rate REAL NOT NULL, interval_hours REAL, available_at INTEGER NOT NULL,
    availability TEXT NOT NULL, raw_ref TEXT NOT NULL
  );
  CREATE TABLE pmi_sync_state (
    key TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL, detail TEXT NOT NULL
  );
  CREATE TABLE pmi_revisions (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, old_data TEXT NOT NULL,
    new_data TEXT NOT NULL, received_at INTEGER NOT NULL, UNIQUE(kind,key,new_data)
  );
  CREATE TABLE pmi_events (
    version TEXT NOT NULL, as_of INTEGER NOT NULL, input_hash TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(version,as_of)
  ) WITHOUT ROWID;
  CREATE TABLE pmi_reports (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE TABLE pmi_locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `,
  // 16: hourly confirmed PMI states. The engine reads 460 days of raw rows, which a 1.6 GB production box
  // cannot afford inside a request, so a child process writes one row per closed hour and the page, the
  // event log and the series all read this table. An older release rolled back onto this database ignores it.
  `
  CREATE TABLE pmi_states (
    version TEXT NOT NULL,
    as_of INTEGER NOT NULL,
    confirmed_at INTEGER,
    primary_state TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    data_revision TEXT NOT NULL,
    computed_at INTEGER NOT NULL,
    frame TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (version, as_of)
  ) WITHOUT ROWID;
  `,
  // 17: PMI live decisions, replay results and state hashes. pmi_states is a revised view that the job rewrites
  // when archives fill in; pmi_live_decisions keeps what the job decided at the time, from the rows it had
  // then, and a trigger refuses any update. Replays older than the state window are computed in a child
  // process and kept in pmi_states_replay, so a request never runs the 460-day engine. pmi_states.point is
  // the compact chart point of the row, so a 90-day series does not parse 2,160 full frames.
  `
  ALTER TABLE pmi_states ADD COLUMN state_hash TEXT;
  ALTER TABLE pmi_states ADD COLUMN point TEXT;
  CREATE TABLE pmi_live_decisions (
    version TEXT NOT NULL,
    as_of INTEGER NOT NULL,
    written_at INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    state_hash TEXT NOT NULL,
    data_revision TEXT NOT NULL,
    frame TEXT NOT NULL,
    state TEXT NOT NULL,
    evidence TEXT NOT NULL,
    PRIMARY KEY (version, as_of)
  ) WITHOUT ROWID;
  CREATE TRIGGER pmi_live_decisions_append_only BEFORE UPDATE ON pmi_live_decisions
  BEGIN SELECT RAISE(ABORT, 'pmi_live_decisions is append-only'); END;
  CREATE TABLE pmi_states_replay (
    version TEXT NOT NULL,
    as_of INTEGER NOT NULL,
    computed_at INTEGER NOT NULL,
    frame TEXT NOT NULL,
    state TEXT NOT NULL,
    series TEXT NOT NULL,
    PRIMARY KEY (version, as_of)
  ) WITHOUT ROWID;
  `,
  // 18: 清算地图：Binance 永续每 5 分钟的持仓量（币，只留约 35 天）和公开推送的真实爆仓单（只留 60 天）。
  `
  CREATE TABLE liq_oi (
    coin TEXT NOT NULL,
    t INTEGER NOT NULL,
    oi REAL NOT NULL,
    PRIMARY KEY (coin, t)
  ) WITHOUT ROWID;
  CREATE TABLE liq_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coin TEXT NOT NULL,
    t INTEGER NOT NULL,
    side TEXT NOT NULL,
    price REAL NOT NULL,
    qty REAL NOT NULL,
    usd REAL NOT NULL
  );
  CREATE INDEX liq_orders_coin_t ON liq_orders(coin, t);
  `,
  // 19: 前瞻记录（2026-12-20）：页面各处的交易信号在收盘时记下当时的入场、止损和规则版本，只追加、不改，
  // 过一段时间按之后的 K 线结算（结算不存表，每次从 K 线重算）。recorded_at 是写入时的钟点（毫秒），
  // 离信号收盘太久的算“补记”，不进实时统计。
  `
  CREATE TABLE fwd_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule TEXT NOT NULL,
    coin TEXT NOT NULL,
    tf TEXT NOT NULL,
    dir INTEGER NOT NULL,
    t INTEGER NOT NULL,
    entry REAL NOT NULL,
    stop REAL,
    atr REAL NOT NULL,
    size REAL NOT NULL DEFAULT 1,
    recorded_at INTEGER NOT NULL,
    version TEXT NOT NULL,
    detail TEXT,
    UNIQUE (rule, coin, dir, t)
  );
  CREATE INDEX fwd_signals_t ON fwd_signals(t);
  CREATE TRIGGER fwd_signals_append_only BEFORE UPDATE ON fwd_signals
  BEGIN SELECT RAISE(ABORT, 'fwd_signals is append-only'); END;
  `,
];

let db: Database.Database | null = null;

/** Apply pending migrations (up to `target`, for tests of an upgrade from an older schema). */
export function migrate(d: Database.Database, target = MIGRATIONS.length) {
  const current = d.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < target; v++) {
    d.transaction(() => {
      d.exec(MIGRATIONS[v]);
      d.pragma(`user_version = ${v + 1}`);
    })();
  }
  return { from: current, to: Math.max(current, target) };
}

export function dbPath() {
  return path.join(/*turbopackIgnore: true*/ env.dataDir, "signallight.db");
}

export function getDb(): Database.Database {
  if (db) return db;
  fs.mkdirSync(env.dataDir, { recursive: true });
  const d = new Database(dbPath());
  d.pragma("journal_mode = WAL");
  d.pragma("synchronous = NORMAL");
  d.pragma("foreign_keys = ON");
  d.pragma("busy_timeout = 5000");
  migrate(d);
  db = d;
  return d;
}

export const SCHEMA_VERSION = MIGRATIONS.length;
