import { NextResponse } from "next/server";
import { getDb } from "@/lib/server/db";
import { requireAdmin } from "@/lib/server/guard";
import { withRoute } from "@/lib/server/route";
import { dataHealth, refreshDataHealth } from "@/lib/pmi/adapters";
import { stateFreshness } from "@/lib/pmi/states";
import { RULES } from "@/lib/pmi/rules";

export const dynamic = "force-dynamic";

/** Read-only: coverage, failures, last success, storage, research version. Nothing here can change data. */
export const GET = withRoute("admin.pmi", async () => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  const d = getDb();
  let storage: { name: string; bytes: number }[] | null = null;
  try {
    storage = d
      .prepare(
        "SELECT name, SUM(pgsize) bytes FROM dbstat WHERE name LIKE 'pmi_%' GROUP BY name ORDER BY bytes DESC",
      )
      .all() as { name: string; bytes: number }[];
  } catch {
    storage = null; // dbstat is not compiled into every SQLite build
  }
  return NextResponse.json({
    version: RULES.version,
    researchVersion: RULES.researchVersion,
    enabled: process.env.PMI_ENABLED === "1",
    archiveEnabled: process.env.PMI_ARCHIVE_ENABLED === "1",
    // admin only: scan once when the state job has not stored a summary yet
    health: dataHealth() ?? refreshDataHealth(),
    states: stateFreshness(),
    storage,
    sync: d
      .prepare(
        "SELECT key,status,updated_at,detail FROM pmi_sync_state ORDER BY updated_at DESC LIMIT 40",
      )
      .all(),
    reports: d
      .prepare("SELECT id,created_at FROM pmi_reports ORDER BY created_at DESC")
      .all(),
    events: d.prepare("SELECT COUNT(*) n, MAX(as_of) last FROM pmi_events").get(),
  });
});
