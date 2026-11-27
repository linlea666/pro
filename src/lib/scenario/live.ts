import { getKlines, SOURCE_LABEL } from "../data/klines.ts";
import { quoteFromBars } from "./quote.ts";

export async function getScenarioQuote() {
  const data = await getKlines("BTC", "5m");
  const venue = data.source === "local" ? data.stored : data.source;
  return quoteFromBars(data.candles, venue ? SOURCE_LABEL[venue] : "本地缓存", data.fetchedAt, data.source === "local");
}
