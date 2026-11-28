import { NextResponse } from "next/server";
import { withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { RANGE_COINS, RANGE_TFS, rangeMeta } from "@/lib/range/live";
import { FP_COINS } from "@/lib/range/rules";

export const dynamic = "force-dynamic";

/** 量化指标目录（以后加别的指标也列在这里） */
export const GET = withRoute("indicators.catalog", async () =>
  NextResponse.json({
    indicators: [
      {
        id: "range",
        name: "震荡智能",
        path: "/indicators/range",
        ...rangeMeta(),
        enabled: getSetting("range.enabled"),
        coins: RANGE_COINS,
        tfs: RANGE_TFS,
        footprintCoins: FP_COINS,
        venues: [{ id: "binance", name: "币安 USDⓈ-M 永续", status: "supported" }, { id: "okx", name: "OKX 永续", status: "unsupported" }],
        aggregation: [{ id: "single", status: "supported" }, { id: "multi", status: "unsupported" }],
        markets: [{ id: "linear_perp", status: "supported" }, { id: "spot", status: "unsupported" }],
      },
    ],
  }),
);
