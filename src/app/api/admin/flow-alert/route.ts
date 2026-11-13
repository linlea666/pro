import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/server/guard";
import { logger } from "@/lib/server/log";
import { getMailConfig } from "@/lib/server/mail";
import { getFlowAlertConfig, saveFlowAlertConfig, sendTestFlowAlert, type FlowAlertInput } from "@/lib/server/flowalert";
import { withRoute } from "@/lib/server/route";

export const dynamic = "force-dynamic";

const body = () => ({ config: getFlowAlertConfig(), mailTo: getMailConfig().to });

export const GET = withRoute("admin.flowAlert.get", async () => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  return NextResponse.json(body());
});

/** `{ action: "save", ...form }` stores the form; `{ action: "test", ...form }` sends a sample with it, without saving. */
export const POST = withRoute("admin.flowAlert.post", async (req: Request) => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  const { action, ...form } = (await req.json().catch(() => ({}))) as FlowAlertInput & { action?: string };
  try {
    if (action === "test") {
      const to = await sendTestFlowAlert(form);
      logger.info("audit", "发送测试 ETF 流向提醒", { username: admin.username, to: to.length });
      return NextResponse.json({ ok: true, message: `测试提醒已发送到 ${to.join("、")}，请查收（也看看垃圾邮件箱）` });
    }
    if (action === "save") {
      const before = getFlowAlertConfig();
      const after = saveFlowAlertConfig(form);
      logger.info("audit", "修改 ETF 流向提醒", { username: admin.username, from: { ...before, to: before.to.length }, to: { ...after, to: after.to.length } });
      return NextResponse.json({ ...body(), message: "ETF 流向提醒设置已保存" });
    }
    return NextResponse.json({ error: "未知操作" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
