import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { logger } from "@/lib/server/log";
import { rangeSeries } from "@/lib/range/view";
import { scopeOf } from "@/lib/range/params";

export const dynamic = "force-dynamic";

/** K 线、箱体、事件标记和副图；`limit` ≤ 1500，`end`（秒）往前翻页 */
export const GET = withRoute("indicators.range.series", async (req: NextRequest) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const q = req.nextUrl.searchParams;
  const scope = scopeOf(q);
  if (!scope) return NextResponse.json({ error: "不支持的币种或周期" }, { status: 400 });
  const limit = Math.max(50, Math.min(1500, Number(q.get("limit")) || 300));
  const end = q.get("end") ? Number(q.get("end")) : undefined;
  if (end !== undefined && !Number.isFinite(end)) return NextResponse.json({ error: "end 不是时间" }, { status: 400 });
  try {
    return NextResponse.json(rangeSeries(scope.coin, scope.tf, limit, end), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    logger.error("engine", "震荡智能图表接口失败", { error: e });
    return NextResponse.json({ error: "图表数据暂时读取失败" }, { status: 500 });
  }
});
