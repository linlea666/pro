import { logger } from "../server/log.ts";
import { raiseAlert } from "../server/alert.ts";
import { getState, setState } from "../server/settings.ts";
import { getJson } from "./klines.ts";
import type { StableDay, StableMover } from "../flows/stable.ts";

/**
 * 稳定币供应（ETF 买盘页的一行，E49）：DefiLlama 免费公开接口，不用 key。
 * 每日总量（`stablecoincharts/all`，所有美元稳定币的 totalCirculatingUSD）只留最近 `KEEP_DAYS` 天，
 * 和各币 30 天变化（`stablecoins` 的 circulatingPrevMonth）一起存在 settings 的 `state.stable.*`，不建表、不加迁移。
 */

const CHART = "https://stablecoins.llama.fi/stablecoincharts/all";
const LIST = "https://stablecoins.llama.fi/stablecoins?includePrices=false";
export const STABLE_SOURCE = "defillama";
/** 一年排位要再往前 30 天，留余量 */
const KEEP_DAYS = 420;
const TIMEOUT_MS = 30_000;

export interface StableSyncResult {
  days: number;
  movers: number;
  lastDay: string | null;
  error?: string;
}

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** 解析 stablecoincharts/all：[{ date: "秒", totalCirculatingUSD: { peggedUSD } }]，按日期排好，只留最近 keep 天。 */
export function parseChart(body: unknown, keep = KEEP_DAYS): StableDay[] {
  if (!Array.isArray(body)) throw new Error(`${STABLE_SOURCE}: chart is not an array`);
  const out = new Map<string, number>();
  for (const r of body as { date?: unknown; totalCirculatingUSD?: { peggedUSD?: unknown } }[]) {
    const t = Number(r?.date);
    const v = num(r?.totalCirculatingUSD?.peggedUSD);
    if (!Number.isFinite(t) || v == null || v <= 0) continue;
    out.set(new Date(t * 1000).toISOString().slice(0, 10), v);
  }
  return [...out].map(([day, total]) => ({ day, total })).sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-keep);
}

/** 解析 stablecoins 列表：每个币现在和 30 天前的美元流通量。 */
export function parseMovers(body: unknown): StableMover[] {
  const list = (body as { peggedAssets?: unknown })?.peggedAssets;
  if (!Array.isArray(list)) throw new Error(`${STABLE_SOURCE}: no peggedAssets`);
  const out: StableMover[] = [];
  for (const a of list as { symbol?: unknown; circulating?: { peggedUSD?: unknown }; circulatingPrevMonth?: { peggedUSD?: unknown } }[]) {
    const now = num(a?.circulating?.peggedUSD);
    const prev = num(a?.circulatingPrevMonth?.peggedUSD);
    if (typeof a?.symbol !== "string" || now == null || prev == null) continue;
    out.push({ symbol: a.symbol, now, change: now - prev });
  }
  return out;
}

/** 下载并存下来；失败时记日志并告警（同类 30 分钟一封），不抛错。 */
export async function syncStablecoins(): Promise<StableSyncResult> {
  const r: StableSyncResult = { days: 0, movers: 0, lastDay: null };
  const errors: string[] = [];
  try {
    const days = parseChart(await getJson(STABLE_SOURCE, CHART, TIMEOUT_MS));
    if (!days.length) throw new Error(`${STABLE_SOURCE}: empty chart`);
    setState("stable.daily", JSON.stringify(days.map((d) => [d.day, Math.round(d.total)])));
    r.days = days.length;
    r.lastDay = days[days.length - 1].day;
  } catch (e) {
    errors.push((e as Error).message);
  }
  try {
    const movers = parseMovers(await getJson(STABLE_SOURCE, LIST, TIMEOUT_MS)).filter((m) => Math.abs(m.change) >= 1e7);
    setState("stable.movers", JSON.stringify(movers.map((m) => [m.symbol, Math.round(m.now), Math.round(m.change)])));
    r.movers = movers.length;
  } catch (e) {
    errors.push((e as Error).message);
  }
  if (errors.length) {
    r.error = errors.join("；");
    logger.warn("datasource", "稳定币供应更新失败", { ...r });
    raiseAlert("datasource", "稳定币供应数据更新失败", { 错误: r.error, 最新一天: stableData().days.at(-1)?.day ?? "无" });
  }
  return r;
}

/** 存着的数据（没有或损坏时为空）。 */
export function stableData(): { days: StableDay[]; movers: StableMover[] } {
  const read = <T,>(key: string, map: (x: unknown[]) => T | null): T[] => {
    try {
      const a = JSON.parse(getState(key) ?? "[]");
      return Array.isArray(a) ? a.map((x) => (Array.isArray(x) ? map(x) : null)).filter((x): x is T => x != null) : [];
    } catch {
      return [];
    }
  };
  return {
    days: read("stable.daily", (x) => (typeof x[0] === "string" && num(x[1]) != null ? { day: x[0], total: x[1] as number } : null)),
    movers: read("stable.movers", (x) => (typeof x[0] === "string" && num(x[1]) != null && num(x[2]) != null ? { symbol: x[0], now: x[1] as number, change: x[2] as number } : null)),
  };
}
