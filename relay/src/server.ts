// HTTP API (protocol kolcue-relay/1, §3). Every route is a signed POST with a JSON body; /v1/stream answers SSE.
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import type { Collector } from "./collector.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { StreamHub } from "./events.ts";
import { errText, log } from "./log.ts";
import { verifySignature } from "./sign.ts";
import type { Snapshot } from "./snapshot.ts";
import { UpstreamError, type UpstreamStats } from "./upstream.ts";

export const PROTOCOL = "kolcue-relay/1";
export const PROVIDER = "csg-binance";
const MAX_BODY = 1 << 20;
const PREVIEW_TIMEOUT_MS = 10_000;

export type ServerDeps = {
  cfg: Pick<Config, "secret" | "allowIps" | "trustProxy">;
  db: Db;
  collector: Collector;
  hub: StreamHub;
  version: string;
  now?: () => number;
};

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message: string) => new HttpError(400, "bad_request", message);

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: http.ServerResponse, e: HttpError): void {
  send(res, e.status, { ok: false, error: { code: e.code, message: e.message } });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(bad("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  let ip = req.socket.remoteAddress || "";
  if (trustProxy) {
    // the proxy in front appends the address it saw; anything to the left could come from the client
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (xff.length) ip = xff[xff.length - 1];
  }
  return ip.replace(/^::ffff:/, "");
}

function isLoopback(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1";
}

// ---------------------------------------------------------------- parameter checks

function int(v: unknown, def: number, min: number, max: number, name: string): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`${name} 应为 ${min}–${max} 的整数`);
  return v;
}

function traderId(v: unknown, name = "trader_id"): string {
  if (typeof v !== "string" || !/^[0-9A-Za-z_-]{1,64}$/.test(v)) throw bad(`${name} 应为非空字符串`);
  return v;
}

function traderIds(v: unknown, name = "trader_ids"): string[] {
  if (!Array.isArray(v) || v.length > 1000) throw bad(`${name} 应为字符串数组`);
  return v.map((x, i) => traderId(x, `${name}[${i}]`));
}

// ---------------------------------------------------------------- traders

type TraderDbRow = {
  trader_id: string;
  name: string;
  avatar_url: string;
  intro: string;
  status: number;
  seen_ms: number;
  stats_json: string | null;
};

function traderItem(d: ServerDeps, r: TraderDbRow) {
  const stats = r.stats_json ? (JSON.parse(r.stats_json) as UpstreamStats) : null;
  return {
    trader_id: r.trader_id,
    name: r.name,
    avatar_url: r.avatar_url,
    intro: r.intro,
    active: d.collector.isActive(r),
    upstream_stats: stats,
  };
}

// ---------------------------------------------------------------- routes

type Handler = (d: ServerDeps, body: Record<string, unknown>, res: http.ServerResponse) => unknown | Promise<unknown>;

const STREAM = Symbol("stream");

const ROUTES: Record<string, Handler> = {
  "/v1/meta": (d) => ({ protocol: PROTOCOL, provider: PROVIDER, version: d.version }),

  "/v1/traders/list": (d, b) => {
    const page = int(b.page, 1, 1, 1_000_000, "page");
    const size = int(b.page_size, 50, 1, 100, "page_size");
    if (b.query !== undefined && typeof b.query !== "string") throw bad("query 应为字符串");
    const q = ((b.query as string | undefined) ?? "").trim();
    const where = q ? "WHERE instr(lower(name), lower(?)) > 0" : "";
    const args = q ? [q] : [];
    const total = (d.db.prepare(`SELECT COUNT(*) AS n FROM traders ${where}`).get(...args) as { n: number }).n;
    const rows = d.db
      .prepare(`SELECT * FROM traders ${where} ORDER BY rank, trader_id LIMIT ? OFFSET ?`)
      .all(...args, size, (page - 1) * size) as TraderDbRow[];
    return { total, items: rows.map((r) => traderItem(d, r)) };
  },

  "/v1/traders/get": async (d, b) => {
    const id = traderId(b.trader_id);
    const row = d.db.prepare("SELECT * FROM traders WHERE trader_id = ?").get(id) as TraderDbRow | undefined;
    if (!row) throw new HttpError(404, "not_found", `交易员 ${id} 不在目录里`);
    let snapshot: Snapshot | null = d.collector.latestSnapshots([id])[0] ?? null;
    if (!snapshot) {
      let timer: NodeJS.Timeout | undefined;
      try {
        snapshot = await Promise.race([
          d.collector.preview(id),
          new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PREVIEW_TIMEOUT_MS))),
        ]);
      } catch (e) {
        if (e instanceof UpstreamError) throw new HttpError(503, "upstream_unavailable", `上游不可用：${e.message}`);
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
    return { trader: traderItem(d, row), snapshot };
  },

  "/v1/subscriptions/set": (d, b) => ({ tracking: d.collector.setSubscriptions(traderIds(b.trader_ids)) }),

  "/v1/snapshots": (d, b) => d.collector.latestSnapshots(b.trader_ids === undefined ? [] : traderIds(b.trader_ids)),

  "/v1/positions/closed": (d, b) => {
    const id = traderId(b.trader_id);
    const limit = int(b.limit, 200, 1, 1000, "limit");
    const before = int(b.before_ms, 0, 0, Number.MAX_SAFE_INTEGER, "before_ms");
    if (!d.collector.isKnown(id)) throw new HttpError(404, "not_found", `交易员 ${id} 不在目录里`);
    return d.collector.closedPositions(id, limit, before);
  },

  "/v1/stream": (d, b, res) => {
    const after = int(b.after_seq, 0, 0, Number.MAX_SAFE_INTEGER, "after_seq");
    d.hub.serve(res, after);
    return STREAM;
  },
};

export function makeHandler(d: ServerDeps): http.RequestListener {
  const now = d.now ?? Date.now;
  return async (req, res) => {
    const started = now();
    const path = (req.url || "/").split("?")[0];
    const ip = clientIp(req, d.cfg.trustProxy);
    try {
      if (req.method === "GET" && path === "/healthz") {
        // local checks only (install / status scripts); nothing here needs a signature
        const direct = req.socket.remoteAddress?.replace(/^::ffff:/, "") || "";
        if (!isLoopback(direct) || req.headers["x-forwarded-for"]) throw new HttpError(404, "not_found", "not found");
        return send(res, 200, {
          ok: true,
          version: d.version,
          tracking: d.collector.tracking().length,
          upstream_ok_ms: d.collector.upstreamOkMs,
          stream: d.hub.active,
        });
      }
      const route = ROUTES[path];
      if (req.method !== "POST" || !route) throw new HttpError(404, "not_found", `没有这个接口：${req.method} ${path}`);
      if (d.cfg.allowIps.length && !d.cfg.allowIps.includes(ip)) throw new HttpError(403, "forbidden_ip", "来源 IP 不在白名单");
      const raw = await readBody(req);
      if (!verifySignature(d.cfg.secret, raw, req.headers["x-relay-signature"] as string | undefined, Math.floor(now() / 1000))) {
        throw new HttpError(401, "bad_signature", "签名缺失、错误或过期");
      }
      let body: unknown;
      try {
        body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      } catch {
        throw bad("JSON 无效");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("请求体应为 JSON 对象");
      const data = await route(d, body as Record<string, unknown>, res);
      if (data === STREAM) {
        log("info", "事件流已连接", { ip, after_seq: (body as { after_seq?: unknown }).after_seq ?? 0 });
        res.on("close", () => log("info", "事件流已断开", { ip }));
        return;
      }
      send(res, 200, { ok: true, data });
      log("debug", "请求", { path, ip, ms: now() - started });
    } catch (e) {
      const he = e instanceof HttpError ? e : new HttpError(500, "internal", "内部错误");
      if (!(e instanceof HttpError)) log("error", "请求处理出错", { path, ip, err: errText(e) });
      else if (he.status !== 404) log("warn", "请求被拒绝", { path, ip, code: he.code, err: he.message });
      if (!res.headersSent) sendError(res, he);
      else res.end();
    }
  };
}

export function createServer(handler: http.RequestListener, tlsCert: string, tlsKey: string): http.Server {
  const server = tlsCert
    ? https.createServer({ cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) }, handler)
    : http.createServer(handler);
  // the event stream stays open for hours; requests themselves are tiny
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.timeout = 0;
  return server;
}
