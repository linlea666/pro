import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { dataHealth } from "@/lib/range/view";

export const dynamic = "force-dynamic";

/** 数据诊断：足迹覆盖和对账、逐笔采集器、各周期算到哪、表大小 */
export const GET = withRoute("indicators.health", async (req: NextRequest) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  return NextResponse.json(dataHealth(), { headers: { "cache-control": "no-store" } });
});
