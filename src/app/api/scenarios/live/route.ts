import type { NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { getScenarioQuote } from "@/lib/scenario/live";

export const dynamic = "force-dynamic";
export const GET = withRoute("scenarios.live", async (req: NextRequest) => {
  const over = limited(req, "scenarios.live", getSetting("rate.publicPerMin"));
  if (over) return over;
  const quote = await getScenarioQuote().catch(() => null);
  return Response.json(quote, { status: quote ? 200 : 503, headers: { "Cache-Control": "no-store" } });
});
