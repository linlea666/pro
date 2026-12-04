import fs from "node:fs";
import { getDb } from "../server/db.ts";

export interface ReportSummary {
  id: string;
  createdAt: number;
  rows: number;
  verdict: string;
  dataVersion: string | null;
  coverageEnd: string | null;
}

/**
 * Load a research report generated on a machine with enough memory into pmi_reports. Idempotent: importing
 * the same file twice leaves one identical row. A report without a creation time is refused, because the
 * replay must be able to tell whether the report existed at the replayed moment.
 */
export function importReport(file: string): ReportSummary {
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const id =
    typeof data.id === "string"
      ? data.id
      : typeof data.version === "string"
        ? data.version
        : null;
  if (!id) throw new Error("报告缺少 id / version");
  if (!Array.isArray(data.rows)) throw new Error("报告缺少 rows");
  if (typeof data.verdict !== "string") throw new Error("报告缺少 verdict");
  if (typeof data.createdAt !== "number")
    throw new Error("报告缺少 createdAt（Unix 秒），无法判断回放时是否已存在");
  getDb()
    .prepare(
      "INSERT INTO pmi_reports VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,data=excluded.data",
    )
    .run(id, data.createdAt, JSON.stringify(data));
  return {
    id,
    createdAt: data.createdAt,
    rows: data.rows.length,
    verdict: data.verdict,
    dataVersion:
      typeof data.dataVersion === "string" ? data.dataVersion : null,
    coverageEnd:
      typeof data.coverageEnd === "string" ? data.coverageEnd : null,
  };
}
