import { NextResponse, type NextRequest } from "next/server";
import { getChanSim, isChanSimCoin } from "@/lib/chansim";
import { logger } from "@/lib/server/log";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

/** 缠论实盘模拟：`?coin=BTC|ETH`，买卖点第一次出现的时刻和价格、三套规则的 1000U 模拟。 */
async function handler(req: NextRequest) {
  const over = limited(req, "chansim", getSetting("rate.publicPerMin"));
  if (over) return over;
  const coin = (req.nextUrl.searchParams.get("coin") ?? "BTC").toUpperCase();
  if (!isChanSimCoin(coin)) return NextResponse.json({ error: "缠论模拟只有 BTC 和 ETH" }, { status: 400 });
  try {
    return NextResponse.json(await getChanSim(coin), { headers: { "cache-control": "public, max-age=30" } });
  } catch (e) {
    logger.error("engine", "缠论模拟接口失败", { error: e, coin });
    return NextResponse.json({ error: "缠论模拟暂时无法计算，请稍后再试" }, { status: 502 });
  }
}

export const GET = withRoute("chansim", handler);
