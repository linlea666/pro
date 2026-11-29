import Link from "next/link";
import { getSetting } from "@/lib/server/settings";
import { currentLineage, RANGE_TFS } from "@/lib/range/live";
import { feedStatus } from "@/lib/range/view";
import { TF_SECONDS } from "@/lib/types";

export const metadata = { title: "量化指标 — 信号灯" };
export const dynamic = "force-dynamic";

const TF_NAME: Record<string, string> = { "1h": "1 小时", "4h": "4 小时", "1d": "日线" };
const bj = (sec: number) =>
  new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 量化指标目录：现在只有震荡智能。状态写实际算到哪根收盘、逐笔采集是否在收，不用笼统的“计算中” */
export default function IndicatorsPage() {
  const on = getSetting("range.enabled");
  const now = Date.now() / 1000;
  const runs = on
    ? RANGE_TFS.map((tf) => {
        const lin = currentLineage("BTC", tf);
        // lastT 是最后一根已算的开盘时刻；落后超过两根算“落后”
        const closeAt = lin ? lin.lastT + TF_SECONDS[tf] : null;
        return { tf, closeAt, behind: closeAt !== null && now - closeAt > 2 * TF_SECONDS[tf] + 600 };
      })
    : [];
  const feed = on ? feedStatus("BTC") : null;
  const behind = runs.some((r) => r.closeAt === null || r.behind);
  const badge = !on ? ["后台未开启", "bg-panel-2 text-ink-3"] : behind ? ["部分周期落后", "bg-warn-soft text-warn"] : ["运行正常", "bg-up-soft text-up"];
  const feedText = !feed ? "逐笔采集：还没有状态" : feed.degraded ? `逐笔采集暂停：${feed.degraded}` : feed.connected ? "逐笔采集：在收" : "逐笔采集：重连中";
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">量化指标</h1>
        <p className="mt-1 text-[12px] text-ink-3">后台在服务器上持续计算，关掉页面也照算。都是研究信号，历史上没有证明优势，不构成开仓信号。</p>
      </div>
      <Link href="/indicators/range" className="card group block p-4 hover:bg-panel-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[16px] font-semibold">震荡智能</h2>
          <span className={`rounded-full px-2 py-0.5 text-[11px] ${badge[1]}`}>{badge[0]}</span>
          <span className="ml-auto text-[13px] text-accent group-hover:underline">打开 →</span>
        </div>
        <p className="mt-1 text-[13px] text-ink-2">ATR 箱体、真实主动成交（逐笔足迹 / K 线主动买入量）、首次冻结预警和突破后跟踪。BTC、ETH · 1 小时 / 4 小时 / 日线。</p>
        {on && (
          <p className="mt-2 text-[12px] text-ink-3">
            BTC 已算到：
            {runs.map((r, i) => (
              <span key={r.tf} className={r.behind || r.closeAt === null ? "text-warn" : undefined}>
                {i ? " · " : ""}
                {TF_NAME[r.tf]} {r.closeAt === null ? "还没开始" : `${bj(r.closeAt)} 收盘`}
              </span>
            ))}
            （北京时间）· <span className={feed?.degraded ? "text-warn" : undefined}>{feedText}</span>
          </p>
        )}
      </Link>
    </div>
  );
}
