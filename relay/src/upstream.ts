// cryptostrategyget.com client and parsers (spec §2). Parsers are strict: anything unexpected throws, and the
// caller drops the whole page rather than guess (§5.3).

export type Side = "long" | "short";

export const PATHS = {
  traders: "/v1/user/api/follow/index/trader/list",
  detail: "/v1/user/api/follow/trader/detail",
  fills: "/v1/user/api/follow/trader/trade/page",
  history: "/v1/user/api/follow/trader/position/history/page",
} as const;

/** Page size for every paged call (the upstream accepts 50; fewer requests than the site's 10). */
export const PAGE_SIZE = 50;

export type ErrorKind = "timeout" | "network" | "rate" | "http" | "challenge" | "envelope" | "parse";

export class UpstreamError extends Error {
  kind: ErrorKind;
  status: number;
  constructor(kind: ErrorKind, message: string, status = 0) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

/** POST a JSON body, return the envelope's `data`. */
export type Call = (path: string, body: Record<string, unknown>) => Promise<unknown>;

export function makeCall(base: string, timeoutMs = 10_000, fetchImpl: typeof fetch = fetch): Call {
  return async (path, body) => {
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(base + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          "User-Agent": UA,
          Origin: "https://cryptostrategyget.com",
          Referer: "https://cryptostrategyget.com/",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      if (name === "TimeoutError" || name === "AbortError") throw new UpstreamError("timeout", `超时 ${timeoutMs}ms`);
      throw new UpstreamError("network", e instanceof Error ? e.message : String(e));
    }
    if (res.status === 429) throw new UpstreamError("rate", "HTTP 429", 429);
    const head = text.trimStart().slice(0, 1);
    if (head === "<") throw new UpstreamError("challenge", `返回了 HTML（HTTP ${res.status}，可能是 Cloudflare 挑战页）`, res.status);
    if (res.status >= 400) throw new UpstreamError("http", `HTTP ${res.status}`, res.status);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError("parse", `响应不是 JSON（HTTP ${res.status}）`, res.status);
    }
    const env = json as { ok?: unknown; code?: unknown; msg?: unknown; data?: unknown };
    if (env?.ok !== true || String(env.code) !== "200") {
      throw new UpstreamError("envelope", `上游返回失败：code=${String(env?.code)} msg=${String(env?.msg)}`, res.status);
    }
    return env.data;
  };
}

// ---------------------------------------------------------------- field helpers

function fail(msg: string): never {
  throw new UpstreamError("parse", msg);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(`${what} 不是对象`);
  return v as Record<string, unknown>;
}

function num(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) fail(`${what} 不是数字：${JSON.stringify(v)}`);
  return n;
}

function optNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
}

/** Upper case, separators removed; throws unless it is plain letters/digits afterwards. */
export function normSymbol(v: unknown): string {
  const s = str(v).toUpperCase().replace(/[-_/]/g, "");
  if (!/^[A-Z0-9]{2,40}$/.test(s)) fail(`symbol 无效：${JSON.stringify(v)}`);
  return s;
}

function holdSide(v: unknown): Side {
  if (v === "多") return "long";
  if (v === "空") return "short";
  fail(`holdSide 无效：${JSON.stringify(v)}`);
}

export function marginMode(v: unknown): "cross" | "isolated" {
  const s = str(v).toLowerCase();
  return s === "isolated" ? "isolated" : "cross";
}

export type Page<T> = { items: T[]; total: number; hasNext: boolean };

function page(data: unknown, what: string): { list: unknown[]; total: number; hasNext: boolean } {
  const d = obj(data, what);
  if (!Array.isArray(d.list)) fail(`${what}.list 不是数组`);
  return { list: d.list, total: num(d.total, `${what}.total`), hasNext: d.hasNextPage === true };
}

// ---------------------------------------------------------------- §2.1 traders

export type UpstreamStats = {
  period: string;
  roi: number | null;
  pnl: number | null;
  win_rate: number | null;
  max_drawdown: number | null;
  trades: number | null;
  equity: number | null;
  updated_ms: number | null;
};

export type TraderRow = {
  trader_id: string;
  name: string;
  avatar_url: string;
  intro: string;
  portfolio_key: string;
  status: number;
  stats: UpstreamStats | null;
};

export function parseTraderPage(data: unknown): Page<TraderRow> {
  const p = page(data, "trader list");
  const items = p.list.map((raw, i): TraderRow => {
    const t = obj(raw, `trader[${i}]`);
    const id = num(t.channelId, `trader[${i}].channelId`);
    if (!Number.isInteger(id) || id <= 0) fail(`trader[${i}].channelId 无效`);
    const s = t.stats && typeof t.stats === "object" ? (t.stats as Record<string, unknown>) : null;
    return {
      trader_id: String(id),
      name: str(t.name),
      avatar_url: str(t.headUrl),
      intro: str(t.intro),
      portfolio_key: str(t.key),
      status: optNum(t.status) ?? 0,
      stats: s && {
        period: str(s.statPeriod) || "30d",
        roi: optNum(s.totalRate),
        pnl: optNum(s.totalProfit),
        win_rate: optNum(s.totalWinRate),
        max_drawdown: optNum(s.maxCancel),
        trades: optNum(s.tradeCount),
        equity: optNum(s.totalAssets),
        updated_ms: optNum(s.updateTime),
      },
    };
  });
  return { items, total: p.total, hasNext: p.hasNext };
}

// ---------------------------------------------------------------- §2.2 detail

export type UpPosition = {
  symbol: string;
  side: Side;
  lever: number;
  size: number;
  entry_px: number;
  margin: number;
  notional: number;
  margin_mode: "cross" | "isolated";
  /** Upstream snapshot time (same for every position of a trader), not the open time. */
  ctime: number;
};

export type DetailPage = { equity: number; total: number; hasNext: boolean; positions: UpPosition[] };

export function parseDetailPage(data: unknown): DetailPage {
  const d = obj(data, "detail");
  const summary = obj(d.summary, "detail.summary");
  const p = page(summary.positionPage, "detail.summary.positionPage");
  const positions = p.list.map((raw, i): UpPosition => {
    const w = `position[${i}]`;
    const x = obj(raw, w);
    const size = num(x.total, `${w}.total`);
    const entry = num(x.openPriceAvg, `${w}.openPriceAvg`);
    if (!(size > 0)) fail(`${w}.total 应大于 0：${size}`);
    if (!(entry > 0)) fail(`${w}.openPriceAvg 应大于 0：${entry}`);
    const ctime = num(x.ctime, `${w}.ctime`);
    if (!(ctime > 0)) fail(`${w}.ctime 无效`);
    return {
      symbol: normSymbol(x.symbol),
      side: holdSide(x.holdSide),
      lever: optNum(x.leverage) ?? 0,
      size,
      entry_px: entry,
      margin: optNum(x.marginSize) ?? 0,
      notional: optNum(x.positionValue) ?? size * entry,
      margin_mode: marginMode(x.marginMode),
      ctime,
    };
  });
  return { equity: optNum(summary.availableBalance) ?? 0, total: p.total, hasNext: p.hasNext, positions };
}

// ---------------------------------------------------------------- §2.3 fills

export type Fill = { symbol: string; side: Side; action: "open" | "close"; ts: number; size: number; price: number };

const FILL_SIDES: Record<string, [Side, "open" | "close"]> = {
  开多: ["long", "open"],
  开空: ["short", "open"],
  平多: ["long", "close"],
  平空: ["short", "close"],
};

export function parseFillPage(data: unknown): Page<Fill> {
  const p = page(data, "trade page");
  const items = p.list.map((raw, i): Fill => {
    const w = `trade[${i}]`;
    const x = obj(raw, w);
    const sa = FILL_SIDES[str(x.side)];
    if (!sa) fail(`${w}.side 无效：${JSON.stringify(x.side)}`);
    const pos = str(x.posSide).toUpperCase();
    if (pos && pos !== (sa[0] === "long" ? "LONG" : "SHORT")) fail(`${w}.posSide 与 side 不一致`);
    const size = num(x.size, `${w}.size`);
    if (!(size > 0)) fail(`${w}.size 应大于 0`);
    const ts = num(x.ctimeFmt, `${w}.ctimeFmt`);
    if (!(ts > 0)) fail(`${w}.ctimeFmt 无效`);
    return { symbol: normSymbol(x.instId), side: sa[0], action: sa[1], ts, size, price: num(x.priceAvg, `${w}.priceAvg`) };
  });
  return { items, total: p.total, hasNext: p.hasNext };
}

// ---------------------------------------------------------------- §2.4 position history

export type UpClosed = {
  symbol: string;
  side: Side;
  lever: number;
  open_px: number;
  close_px: number;
  open_total: number;
  close_total: number;
  pnl: number;
  /** First opening fill of the position. */
  create_ms: number;
  /** Last closing fill. */
  utime_ms: number;
};

export function parseHistoryPage(data: unknown): Page<UpClosed> {
  const p = page(data, "history page");
  const items = p.list.map((raw, i): UpClosed => {
    const w = `history[${i}]`;
    const x = obj(raw, w);
    const create = num(x.createTime, `${w}.createTime`);
    const utime = num(x.utimeFmt, `${w}.utimeFmt`);
    if (!(create > 0 && utime > 0)) fail(`${w} 时间无效`);
    return {
      symbol: normSymbol(x.symbol),
      side: holdSide(x.holdSide),
      lever: optNum(x.leverage) ?? 0,
      open_px: num(x.openAvgPrice, `${w}.openAvgPrice`),
      close_px: num(x.closeAvgPrice, `${w}.closeAvgPrice`),
      open_total: num(x.openTotalPos, `${w}.openTotalPos`),
      close_total: num(x.closeTotalPos, `${w}.closeTotalPos`),
      pnl: num(x.netProfit, `${w}.netProfit`),
      create_ms: create,
      utime_ms: utime,
    };
  });
  return { items, total: p.total, hasNext: p.hasNext };
}

// ---------------------------------------------------------------- request bodies

export function traderListBody(pageNum: number) {
  return { days: "30d", name: "", channel: "Binance", pageSize: PAGE_SIZE, pageNum, orderBy: 1, loading: false };
}

export function detailBody(traderId: string, pageNum: number) {
  return { channelId: Number(traderId), channel: "Binance", pageNum, pageSize: PAGE_SIZE };
}

export function pagedBody(traderId: string, pageNum: number) {
  return { pageNum, pageSize: PAGE_SIZE, loading: false, channelId: Number(traderId), channel: "Binance" };
}
