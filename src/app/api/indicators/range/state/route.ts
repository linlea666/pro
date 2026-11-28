import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { logger } from "@/lib/server/log";
import { rangeState } from "@/lib/range/view";
import { scopeOf } from "@/lib/range/params";

export const dynamic = "force-dynamic";

/** 实时和已确认状态（只读后台算好的结果；现价只作显示） */
export const GET = withRoute("indicators.range.state", async (req: NextRequest) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const scope = scopeOf(req.nextUrl.searchParams);
  if (!scope) return NextResponse.json({ error: "不支持的币种或周期" }, { status: 400 });
  try {
    return NextResponse.json(await rangeState(scope.coin, scope.tf), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    logger.error("engine", "震荡智能状态接口失败", { error: e });
    return NextResponse.json({ error: "状态暂时读取失败" }, { status: 500 });
  }
});
