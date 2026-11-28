import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { readBacktestTrades } from "@/lib/range/backtests";

export const dynamic = "force-dynamic";

/** 逐笔交易：分页（offset / limit ≤ 1000），`format=csv` 导出全部 */
export const GET = withRoute("indicators.backtests.trades", async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const { id } = await ctx.params;
  if (!/^[0-9a-f]{12}$/.test(id)) return NextResponse.json({ error: "实验 ID 不合法" }, { status: 400 });
  const q = req.nextUrl.searchParams;
  if (q.get("format") === "csv") {
    const rows = readBacktestTrades(id, 0, 200000) as Record<string, unknown>[];
    if (!rows.length) return NextResponse.json({ error: "没有交易" }, { status: 404 });
    const keys = Object.keys(rows[0]);
    const body = [keys.join(","), ...rows.map((r) => keys.map((k) => String(r[k] ?? "")).join(","))].join("\n");
    return new NextResponse(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="range-backtest-${id}.csv"` } });
  }
  const offset = Math.max(0, Number(q.get("offset")) || 0), limit = Math.min(1000, Math.max(1, Number(q.get("limit")) || 200));
  return NextResponse.json({ id, offset, trades: readBacktestTrades(id, offset, limit) });
});
