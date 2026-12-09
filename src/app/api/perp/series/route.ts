import type { NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { series, parseQuery } from "@/lib/pmi/page";
export const dynamic = "force-dynamic";
export const GET = withRoute("pmi-series", (req: NextRequest) => {
  const blocked = limited(req, "pmi", 20);
  if (blocked) return blocked;
  let q;
  try {
    q = parseQuery(req.nextUrl.searchParams);
  } catch (e) {
    return Response.json(
      { status: "unsupported", error: (e as Error).message },
      { status: 400 },
    );
  }
  const body = series(q.asOf, q.days, q.points);
  return Response.json(
    { source: "binance-futures", symbol: "BTCUSDT", ...body },
    {
      status: body.status === "computing" ? 202 : 200,
      headers: { "cache-control": "no-store" },
    },
  );
});
