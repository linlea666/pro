import Link from "next/link";
import { getSetting } from "@/lib/server/settings";

export const metadata = { title: "量化指标 — 信号灯" };
export const dynamic = "force-dynamic";

/** 量化指标目录：现在只有震荡智能 */
export default function IndicatorsPage() {
  const on = getSetting("range.enabled");
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">量化指标</h1>
        <p className="mt-1 text-[12px] text-ink-3">后台在服务器上持续计算，关掉页面也照算。都是研究信号，历史上没有证明优势，不构成开仓信号。</p>
      </div>
      <Link href="/indicators/range" className="card block p-4 hover:bg-panel-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[16px] font-semibold">震荡智能</h2>
          <span className={`rounded-full px-2 py-0.5 text-[11px] ${on ? "bg-up-soft text-up" : "bg-panel-2 text-ink-3"}`}>{on ? "后台计算中" : "后台未开启"}</span>
        </div>
        <p className="mt-1 text-[13px] text-ink-2">ATR 箱体、真实主动成交（逐笔足迹 / K 线主动买入量）、首次冻结预警和突破后跟踪。BTC、ETH · 1 小时 / 4 小时 / 日线。</p>
      </Link>
    </div>
  );
}
