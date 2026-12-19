import { NextResponse, type NextRequest } from "next/server";
import { DEFAULT_WINDOW, getLiq, isLiqCoin, isLiqWindow } from "@/lib/liq/page";
import { logger } from "@/lib/server/log";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

/** 清算地图：`?coin=BTC|ETH&window=24h|7d|30d`，BTC / ETH 估算的强平分布、清算区、变化拆解和真实爆仓。 */
async function handler(req: NextRequest) {
  const over = limited(req, "liq", getSetting("rate.publicPerMin"));
  if (over) return over;
  const coin = (req.nextUrl.searchParams.get("coin") ?? "BTC").toUpperCase();
  if (!isLiqCoin(coin)) return NextResponse.json({ error: "清算地图只有 BTC 和 ETH" }, { status: 400 });
  const window = req.nextUrl.searchParams.get("window") ?? DEFAULT_WINDOW;
  if (!isLiqWindow(window)) return NextResponse.json({ error: "统计窗口只有 24h、7d、30d" }, { status: 400 });
  try {
    return NextResponse.json(await getLiq(coin, window), { headers: { "cache-control": "public, max-age=20" } });
  } catch (e) {
    logger.error("engine", "清算地图接口失败", { error: e, coin });
    return NextResponse.json({ error: "清算地图暂时无法计算，请稍后再试" }, { status: 502 });
  }
}

export const GET = withRoute("liq", handler);
