import type { Timeframe } from "../types.ts";
import { RANGE_COINS, RANGE_TFS } from "./live.ts";

/** 接口参数校验：币和周期只收支持的，其余返回 null（接口回 400） */
export function scopeOf(q: URLSearchParams): { coin: string; tf: Timeframe } | null {
  const coin = (q.get("coin") ?? "BTC").toUpperCase();
  const tf = (q.get("tf") ?? "4h") as Timeframe;
  if (!RANGE_COINS.includes(coin) || !RANGE_TFS.includes(tf)) return null;
  return { coin, tf };
}
