// Event log (§3.9, §5.3): every snapshot / health event is committed to SQLite before it is streamed, so a
// reconnect with after_seq replays exactly what was missed. Kept 24 hours.
import type { ServerResponse } from "node:http";
import type { Db } from "./db.ts";

export const KEEP_EVENTS_MS = 24 * 3600_000;
export const PING_MS = 15_000;

export type EventRow = { seq: number; type: string; body: string };

export class EventStore {
  private db: Db;
  private listeners = new Set<() => void>();

  constructor(db: Db) {
    this.db = db;
  }

  /** Append inside the caller's transaction if there is one; listeners are told after the commit. */
  append(type: "snapshot" | "health", traderId: string, body: unknown, atMs: number): number {
    const info = this.db
      .prepare("INSERT INTO events (type, trader_id, at_ms, body) VALUES (?, ?, ?, ?)")
      .run(type, traderId, atMs, JSON.stringify(body));
    return Number(info.lastInsertRowid);
  }

  notify(): void {
    for (const l of this.listeners) l();
  }

  onAppend(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  after(seq: number, limit = 200): EventRow[] {
    return this.db.prepare("SELECT seq, type, body FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, limit) as EventRow[];
  }

  /** Highest seq ever assigned (AUTOINCREMENT never reuses one, even after pruning). */
  maxSeq(): number {
    const r = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    return r?.seq ?? 0;
  }

  minSeq(): number | null {
    const r = this.db.prepare("SELECT MIN(seq) AS s FROM events").get() as { s: number | null };
    return r.s;
  }

  prune(nowMs: number): number {
    return this.db.prepare("DELETE FROM events WHERE at_ms < ?").run(nowMs - KEEP_EVENTS_MS).changes;
  }

  /** Where a stream asking for after_seq starts: null means send `reset` and start from now. */
  resumeFrom(afterSeq: number): number | null {
    const max = this.maxSeq();
    if (afterSeq === 0) return max;
    if (afterSeq > max) return null; // a seq this database never issued
    if (afterSeq === max) return max;
    const min = this.minSeq();
    if (min === null || min > afterSeq + 1) return null; // some of (after_seq, max] were pruned
    return afterSeq;
  }
}

function frame(seq: number | null, event: string, data: string): string {
  return (seq !== null ? `id: ${seq}\n` : "") + `event: ${event}\ndata: ${data}\n\n`;
}

/** One open stream at a time; a new one closes the old (§3.9). */
export class StreamHub {
  private store: EventStore;
  private ping: () => unknown;
  private pingMs: number;
  private current: { res: ServerResponse; close: () => void } | null = null;

  constructor(store: EventStore, ping: () => unknown, pingMs = PING_MS) {
    this.store = store;
    this.ping = ping;
    this.pingMs = pingMs;
  }

  get active(): boolean {
    return this.current !== null;
  }

  closeAll(): void {
    this.current?.close();
  }

  serve(res: ServerResponse, afterSeq: number): void {
    this.current?.close();
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.socket?.setNoDelay(true);
    res.socket?.setTimeout(0);
    res.flushHeaders();

    let closed = false;
    let pumping = false;
    let again = false;
    let cursor = this.store.resumeFrom(afterSeq);
    let pending = "";
    if (cursor === null) {
      pending = frame(null, "reset", "{}");
      cursor = this.store.maxSeq();
    }

    const write = (chunk: string): Promise<void> => {
      if (closed) return Promise.resolve();
      if (res.write(chunk)) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          res.off("drain", done);
          res.off("close", done);
          resolve();
        };
        res.on("drain", done);
        res.on("close", done);
      });
    };

    const pump = async () => {
      if (pumping) {
        again = true;
        return;
      }
      pumping = true;
      try {
        do {
          again = false;
          for (;;) {
            if (closed) return;
            const rows = this.store.after(cursor!);
            if (!rows.length) break;
            for (const r of rows) {
              await write(frame(r.seq, r.type, r.body));
              cursor = r.seq;
              if (closed) return;
            }
          }
        } while (again);
      } finally {
        pumping = false;
      }
    };

    const timer = setInterval(() => void write(frame(null, "ping", JSON.stringify(this.ping()))), this.pingMs);
    const off = this.store.onAppend(() => void pump());
    const me = {
      res,
      close: () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        off();
        if (this.current === me) this.current = null;
        res.end();
      },
    };
    this.current = me;
    res.on("close", me.close);
    void (async () => {
      if (pending) await write(pending);
      await pump();
    })();
  }
}
