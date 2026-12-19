import { NextResponse, type NextRequest } from "next/server";
import { getForwardPage } from "@/lib/server/forward";
import { logger } from "@/lib/server/log";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

const DAYS = new Set([0, 7, 30, 90]);

/** 前瞻成绩单：`?days=0|7|30|90`（0 = 全部），每条规则的实时记录和按之后 K 线的结算。 */
async function handler(req: NextRequest) {
  const over = limited(req, "forward", getSetting("rate.publicPerMin"));
  if (over) return over;
  const days = Number(req.nextUrl.searchParams.get("days") ?? 0);
  if (!DAYS.has(days)) return NextResponse.json({ error: "时间范围只能是 0、7、30、90 天" }, { status: 400 });
  try {
    return NextResponse.json(await getForwardPage(days), { headers: { "cache-control": "public, max-age=60" } });
  } catch (e) {
    logger.error("engine", "前瞻成绩单接口失败", { error: e });
    return NextResponse.json({ error: "前瞻成绩单暂时无法计算，请稍后再试" }, { status: 502 });
  }
}

export const GET = withRoute("forward", handler);
