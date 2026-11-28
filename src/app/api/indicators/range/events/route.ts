import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { getSetting } from "@/lib/server/settings";
import { currentLineage, readEvents, readSnapshot } from "@/lib/range/live";
import { scopeOf } from "@/lib/range/params";

export const dynamic = "force-dynamic";

const csvCell = (v: unknown) => {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * 事件（追加式，发出后不改）。`types` 逗号分隔筛选，`before`（秒）翻页，`format=csv` 导出；
 * `snapshotAt`（秒）返回那根收盘时冻结的快照。
 */
export const GET = withRoute("indicators.range.events", async (req: NextRequest) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const q = req.nextUrl.searchParams;
  const scope = scopeOf(q);
  if (!scope) return NextResponse.json({ error: "不支持的币种或周期" }, { status: 400 });
  const lin = currentLineage(scope.coin, scope.tf);
  if (!lin) return NextResponse.json({ lineage: null, events: [] });
  const at = q.get("snapshotAt");
  if (at) return NextResponse.json({ lineage: lin.lineage, snapshot: readSnapshot(lin.lineage, Number(at)) });
  const types = (q.get("types") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const before = q.get("before") ? Number(q.get("before")) : undefined;
  const csv = q.get("format") === "csv";
  const limit = Math.min(csv ? 5000 : 200, Math.max(1, Number(q.get("limit")) || (csv ? 5000 : 50)));
  const events = readEvents(lin.lineage, { limit, beforeT: before, types });
  if (!csv) return NextResponse.json({ lineage: lin.lineage, events });
  const head = ["time_utc", "bar_open", "type", "model", "dir", "price", "box_id", "seq", "data", "created_at", "lineage"];
  const lines = [head.join(",")].concat(
    events.map((e) => [new Date(e.t * 1000).toISOString(), e.t, e.type, e.model ?? "", e.dir ?? "", e.price, e.boxId, e.seq, e.data, new Date(e.createdAt).toISOString(), lin.lineage].map(csvCell).join(",")),
  );
  return new NextResponse(lines.join("\n"), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="range-${scope.coin}-${scope.tf}-events.csv"` },
  });
});
