import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { limited, withRoute } from "@/lib/server/route";
import { requireAdmin } from "@/lib/server/guard";
import { getSetting } from "@/lib/server/settings";
import { logger } from "@/lib/server/log";
import { listBacktests } from "@/lib/range/backtests";
import { scopeOf } from "@/lib/range/params";

export const dynamic = "force-dynamic";

const g = globalThis as unknown as { __slRangeBacktest?: boolean };

/** 回测列表（公开只读） */
export const GET = withRoute("indicators.backtests.list", async (req: NextRequest) => {
  const over = limited(req, "range", getSetting("rate.publicPerMin"));
  if (over) return over;
  const q = req.nextUrl.searchParams;
  return NextResponse.json({ runs: listBacktests(q.get("coin")?.toUpperCase() || undefined, q.get("tf") || undefined), running: !!g.__slRangeBacktest });
});

/**
 * 发起一次回测（管理员；同一时间只跑一个，子进程、低优先级、heap 384 MB），完成后出现在列表里。
 * body: { coin, tf, feePct?, slipPct? }
 */
export const POST = withRoute("indicators.backtests.run", async (req: NextRequest) => {
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  const over = limited(req, "range-backtest", 6);
  if (over) return over;
  const b = (await req.json().catch(() => ({}))) as { coin?: string; tf?: string; feePct?: number; slipPct?: number };
  const scope = scopeOf(new URLSearchParams({ coin: b.coin ?? "", tf: b.tf ?? "" }));
  if (!scope) return NextResponse.json({ error: "不支持的币种或周期" }, { status: 400 });
  const fee = b.feePct ?? 0.06, slip = b.slipPct ?? 0.02;
  if (!(fee >= 0 && fee <= 1 && slip >= 0 && slip <= 1)) return NextResponse.json({ error: "手续费 / 滑点需在 0–1% 之间" }, { status: 400 });
  if (g.__slRangeBacktest) return NextResponse.json({ error: "已经有一个回测在跑，请稍后" }, { status: 409 });
  g.__slRangeBacktest = true;
  const cli = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "cli.ts");
  const child = spawn(process.execPath, ["--max-old-space-size=384", "--no-warnings", "--experimental-strip-types", cli, "range", "--coin", scope.coin, "--tf", scope.tf, "--backtest", "--fee", String(fee), "--slip", String(slip)], { stdio: "ignore", env: process.env });
  try {
    if (child.pid) os.setPriority(child.pid, 10);
  } catch {}
  const timer = setTimeout(() => child.kill("SIGKILL"), 10 * 60_000);
  child.on("exit", (code) => {
    clearTimeout(timer);
    g.__slRangeBacktest = false;
    if (code !== 0) logger.error("engine", "震荡智能回测失败", { coin: scope.coin, tf: scope.tf, code });
  });
  child.on("error", () => (g.__slRangeBacktest = false));
  logger.info("audit", "发起震荡智能回测", { username: admin.username, ...scope, fee, slip });
  return NextResponse.json({ ok: true, message: "回测已开始，几十秒后刷新列表" }, { status: 202 });
});
