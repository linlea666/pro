import type { Rank } from "./types.ts";
/**
 * The reference window of a historical rank as it actually was. A rank needs at least RULES.minRankDays of
 * history, so a "365-day" rank can stand on as little as 90 days; the page must say so instead of 365.
 * Display only: the engine never imports this file.
 */
export function rankWindow(rank: Rank, targetDays: number) {
  const days = Math.floor(rank.spanHours / 24);
  return days >= targetDays
    ? `过去 ${targetDays} 天`
    : `已有的 ${days} 天（不足 ${targetDays} 天）`;
}
