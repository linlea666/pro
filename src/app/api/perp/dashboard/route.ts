import type { NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { dashboardLive, parseQuery } from "@/lib/pmi/page";
export const dynamic = "force-dynamic";
export const GET = withRoute("pmi-dashboard", async (req: NextRequest) => {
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
  const body = await dashboardLive(q.asOf, q.outcome, q.replay);
  return Response.json(body, {
    status: body.status === "computing" ? 202 : 200,
    headers: { "cache-control": "no-store" },
  });
});
