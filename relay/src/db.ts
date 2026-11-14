// SQLite storage. Migrations are append-only: never edit an entry that has shipped, add a new one.
import Database from "better-sqlite3";

export type Db = Database.Database;

const MIGRATIONS: string[] = [
  `CREATE TABLE traders (
     trader_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', avatar_url TEXT NOT NULL DEFAULT '',
     intro TEXT NOT NULL DEFAULT '', portfolio_key TEXT NOT NULL DEFAULT '', status INTEGER NOT NULL DEFAULT 1,
     rank INTEGER NOT NULL DEFAULT 0, stats_json TEXT, seen_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
   CREATE TABLE subscriptions (trader_id TEXT PRIMARY KEY, since_ms INTEGER NOT NULL);
   -- per-trader collection state; synced = the ledger has been reconciled with a snapshot at least once
   CREATE TABLE tracker (trader_id TEXT PRIMARY KEY, synced INTEGER NOT NULL DEFAULT 0,
     history_done INTEGER NOT NULL DEFAULT 0, last_new_fill_ms INTEGER NOT NULL DEFAULT 0,
     last_fill_ts INTEGER NOT NULL DEFAULT 0, has_positions INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE ledger (trader_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, opened_ms INTEGER NOT NULL,
     position_id TEXT NOT NULL, open INTEGER NOT NULL, closed_ms INTEGER NOT NULL DEFAULT 0, closed_by TEXT NOT NULL DEFAULT '',
     size REAL NOT NULL DEFAULT 0, peak REAL NOT NULL DEFAULT 0, size_ms INTEGER NOT NULL DEFAULT 0,
     last_open_ms INTEGER NOT NULL DEFAULT 0, last_close_ms INTEGER NOT NULL DEFAULT 0, src TEXT NOT NULL,
     PRIMARY KEY (trader_id, position_id));
   CREATE INDEX ledger_key ON ledger (trader_id, symbol, side, opened_ms);
   CREATE TABLE fills (trader_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, action TEXT NOT NULL,
     ts_ms INTEGER NOT NULL, size REAL NOT NULL, price REAL NOT NULL, seen_ms INTEGER NOT NULL,
     UNIQUE (trader_id, symbol, side, action, ts_ms, size, price));
   CREATE INDEX fills_time ON fills (trader_id, ts_ms);
   CREATE TABLE closed (trader_id TEXT NOT NULL, position_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
     opened_ms INTEGER NOT NULL, closed_ms INTEGER NOT NULL, create_ms INTEGER NOT NULL, open_px REAL NOT NULL,
     close_px REAL NOT NULL, size REAL NOT NULL, lever REAL NOT NULL, margin REAL NOT NULL, pnl REAL NOT NULL,
     full INTEGER NOT NULL, PRIMARY KEY (trader_id, position_id));
   CREATE INDEX closed_time ON closed (trader_id, closed_ms);
   CREATE UNIQUE INDEX closed_upstream ON closed (trader_id, symbol, side, create_ms, closed_ms);
   -- the latest snapshot sent for each trader; estimated = taken_ms is not an upstream ctime (empty account)
   CREATE TABLE snapshots (trader_id TEXT PRIMARY KEY, taken_ms INTEGER NOT NULL, sent_ms INTEGER NOT NULL,
     estimated INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL);
   CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, trader_id TEXT NOT NULL,
     at_ms INTEGER NOT NULL, body TEXT NOT NULL);
   CREATE INDEX events_time ON events (at_ms);
   CREATE TABLE health (trader_id TEXT PRIMARY KEY, state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', at_ms INTEGER NOT NULL);`,
];

export function openDb(path: string): Db {
  const d = new Database(path);
  d.pragma("journal_mode = WAL");
  d.pragma("synchronous = FULL");
  d.pragma("busy_timeout = 5000");
  const current = d.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    d.transaction(() => {
      d.exec(MIGRATIONS[v]);
      d.pragma(`user_version = ${v + 1}`);
    })();
  }
  return d;
}
