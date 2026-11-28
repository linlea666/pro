import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { readBacktest } from "@/lib/range/backtests";

export const dynamic = "force-dynamic";

/** 一次回测的报告（含逐个预警、逐个箱体） */
export const GET = withRoute("indicators.backtests.get", async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const { id } = await ctx.params;
  if (!/^[0-9a-f]{12}$/.test(id)) return NextResponse.json({ error: "实验 ID 不合法" }, { status: 400 });
  const r = readBacktest(id);
  return r ? NextResponse.json(r) : NextResponse.json({ error: "没有这次回测" }, { status: 404 });
});
