import type { NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { researchReport, parseQuery } from "@/lib/pmi/page";
export const dynamic = "force-dynamic";
export const GET = withRoute("pmi-research", (req: NextRequest) => {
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
  return Response.json(researchReport(q.asOf), {
    headers: { "cache-control": "no-store" },
  });
});
