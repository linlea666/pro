import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/server/guard";
import { logger } from "@/lib/server/log";
import { getMailConfig } from "@/lib/server/mail";
import { getRangeAlertConfig, saveRangeAlertConfig, sendRangeTestAlert, type RangeAlertInput } from "@/lib/server/rangealert";
import { RANGE_COINS, RANGE_TFS } from "@/lib/range/live";
import { withRoute } from "@/lib/server/route";

export const dynamic = "force-dynamic";

const body = () => ({ config: getRangeAlertConfig(), coins: RANGE_COINS, tfs: RANGE_TFS, mailTo: getMailConfig().to });

export const GET = withRoute("admin.rangeAlert.get", async () => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  return NextResponse.json(body());
});

/** `{ action: "save", ...form }` 保存；`{ action: "test", ...form }` 按表单发一封测试，不保存 */
export const POST = withRoute("admin.rangeAlert.post", async (req: Request) => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  const { action, ...form } = (await req.json().catch(() => ({}))) as RangeAlertInput & { action?: string };
  try {
    if (action === "test") {
      const to = await sendRangeTestAlert(form);
      logger.info("audit", "发送测试震荡智能提醒", { username: admin.username, to: to.length });
      return NextResponse.json({ ok: true, message: `测试提醒已发送到 ${to.join("、")}，请查收（也看看垃圾邮件箱）` });
    }
    if (action === "save") {
      const before = getRangeAlertConfig();
      const after = saveRangeAlertConfig(form);
      logger.info("audit", "修改震荡智能提醒", { username: admin.username, from: { ...before, to: before.to.length }, to: { ...after, to: after.to.length } });
      return NextResponse.json({ ...body(), message: "震荡智能提醒设置已保存" });
    }
    return NextResponse.json({ error: "未知操作" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
