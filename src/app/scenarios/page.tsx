import Link from "next/link";
import { ScenarioNow } from "@/components/ScenarioNow";
import { getScenarioQuote } from "@/lib/scenario/live";
import { FRONT_ENTRY, HOUR, START, price, structureText } from "@/lib/scenario/btc";
import { hourlyScenario } from "@/lib/scenario/load";

export const dynamic = "force-dynamic";
export const metadata = { title: "博主预案 · K 哥 BTC — 信号灯" };
const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const fmt = (x?: number | null) => x == null ? "—" : price(x);
const card = "card space-y-2 p-4 sm:p-5";
const muted = "text-sm leading-relaxed text-ink-2";

export default async function ScenariosPage({ searchParams }: { searchParams: Promise<{ at?: string }> }) {
  const { at } = await searchParams;
  const now = Math.floor(Date.now() / 1000);
  const replay = at === undefined ? null : Number(at);
  const valid = replay === null || (Number.isSafeInteger(replay) && replay >= START && replay <= now && replay % HOUR === 0);
  const [view, quote] = await Promise.all([
    valid ? hourlyScenario(replay ?? now).catch(() => null) : null,
    replay === null ? getScenarioQuote().catch(() => null) : null,
  ]);
  const last = view?.last;
  const end = last ? last.t + HOUR : 0;
  const context = view?.context;
  const three = context?.threeDay, week = context?.week;
  const latest = view?.events.filter(e => e.shape).at(-1);
  const stage = view?.stage;
  const next = stage === "反弹试高" ? "继续看本轮高点附近的小时收盘。突破 66,000 后观察继续有效。"
    : stage === "低位观察" ? "等待 4 小时摆动低点确认，再启用低位反弹测算。"
    : stage === "低位后的反弹" ? "跟踪反弹测算位和 4 小时结构，同时观察中长期转强条件。"
    : stage === "观察回落" ? "观察约 55,000 的前低，以及 52,000 以下的深回测。"
    : stage === "提前转牛条件已满足" ? "本期下跌预案结束，证据和触发时刻已归入事件记录。"
    : stage === "大反弹后转弱" ? "观察深跌分支的 41,500／40,000，以及周线能否重新转强。"
    : "等待小时最高价进入 63,000 附近。";
  return <div className="mx-auto max-w-5xl space-y-4">
    <header className="space-y-1">
      <p className="text-sm text-ink-3">博主预案 · 2026 年 11 月 27 日</p>
      <h1 className="text-2xl font-semibold tracking-tight">K 哥的 BTC 路径跟踪</h1>
      <p className={muted}>录制时约 61,500 美元。按视频摘要跟踪反弹试高、低位回测和后续两条路径。</p>
    </header>
    {replay !== null && <p className={card}>{valid ? `回看至 ${stamp(replay)}` : "回看时间无效，请选择预案开始后的小时收盘。"} · <Link className="underline" href="/scenarios">返回实时</Link></p>}
    <ScenarioNow key={replay ?? "live"} initial={quote} close={last?.c ?? null} end={end} venue={view?.label}
      stage={stage} next={view ? next : "小时历史补齐后恢复预案跟踪。"} entry={FRONT_ENTRY}
      serverNow={now} delayed={!!(view?.stored || view?.gap)} replay={replay !== null} />
    <div className="grid gap-4 sm:grid-cols-2">
      <section className={card}><h2 className="font-semibold">1 小时 · 试高形态</h2>
        <p>{latest?.title ?? (view ? "尚无符合条件的收盘形态" : "等待数据")}</p>
        {latest && <p className={muted}>{stamp(latest.end)} · {latest.detail}</p>}
        <p className={muted}>前高约 63,000，预计压力带 65,000–66,000。本轮试高点 {fmt(view?.peak || null)}。</p>
      </section>
      <section className={card}><h2 className="font-semibold">4 小时 · 价格结构</h2>
        <p>{structureText(view?.four)}</p>
        <p className={muted}>最近确认高点 {fmt(view?.four?.lastHigh?.price)}，前一个 {fmt(view?.four?.prevHigh?.price)}。最近确认低点 {fmt(view?.four?.lastLow?.price)}，前一个 {fmt(view?.four?.prevLow?.price)}。</p>
      </section>
      <section className={card}><h2 className="font-semibold">三日线 · 回踩与均线</h2>
        {three ? <><p>EMA10／20　{fmt(three.fast)} ／ {fmt(three.slow)}</p><p className={muted}>参考低点 {fmt(three.support)}，已独立回踩 {three.tests} 次。慢线本根斜率 {three.slope.toFixed(2)}%，{three.flattened ? "已出现回踩后走平" : "等待回踩后走平"}。{three.breakout ? "已放量突破均线群" : "等待放量突破"}，两线{three.rising ? "均在上行" : "尚未同时上行"}。</p>
          <p className="text-xs text-ink-3">{context?.label} · {stamp(three.end)}</p></> : <p className={muted}>等待足够的完整三日线。</p>}
      </section>
      <section className={card}><h2 className="font-semibold">周线 · MACD 零轴</h2>
        {week ? <><p>DIF {fmt(week.dif)} ／ DEA {fmt(week.dea)}</p><p className={muted}>{week.divergence ? "两个确认低点形成 DIF 底背离" : "最近两个低点尚无确认的 DIF 底背离"}。自对比低点起挑战零轴 {week.visits} 次，{week.holding ? "已连续两周收在零轴上方" : week.above ? "已站上，等待第二周" : "仍在零轴下方"}，DIF 本周{week.rising ? "上行" : "持平或回落"}。</p>
        <p className="text-xs text-ink-3">{context?.label} · {stamp(week.end)}</p></> : <p className={muted}>等待足够的完整周线。</p>}
      </section>
    </div>
    <section className={card}><h2 className="font-semibold">低位后的两条路径</h2>
      <p className={muted}>视频把 55,201 视为已出现的周线扩展支撑。浅回测可在约 55,000 结束，较深目标为 52,000 以下、约 50,000–51,000。已观察低点 {fmt(view?.low)}，已确认反弹锚点 {fmt(view?.anchorLow)}。</p>
      <table className="w-full text-left text-sm"><caption className="sr-only">反弹档位比较，美元</caption><thead className="text-ink-3"><tr><th>收复跌幅</th><th>原图估算</th><th>按实际低点</th></tr></thead><tbody>{[[0.382,65100],[0.5,69400],[0.618,73700],[0.7,77000]].map(([r,target]) => <tr key={r} className="border-t border-line"><td className="py-2">{+(r*100).toFixed(1)}%</td><td>{fmt(target)}</td><td>{fmt(view?.anchorLow ? view.anchorLow + (87_000 - view.anchorLow) * r : null)}</td></tr>)}</tbody></table>
      <p className={muted}>原图假设低点 51,200，实际测算以约 87,000 为上锚。反弹后若受压，继续观察 41,500／40,000；若三日均线及周线零轴转强，并有小周期结构配合，则跟踪博主提前转牛的分支。</p>
      <p className="text-sm font-medium">{stage === "提前转牛条件已满足" ? "转牛条件 · 项目量化口径已满足" : !three || !week ? "转牛条件 · 等待完整数据" : "转牛条件 · 仍在观察"}</p>
    </section>
    <section className={card}><h2 className="font-semibold">事件记录</h2>
      {!view?.events.length && <p className={muted}>{view ? "截至所选时间，尚无预案事件。" : "行情补齐后显示。"}</p>}
      <ol className="divide-y divide-line">{view?.events.slice().reverse().map(e => <li key={e.end + e.title + e.detail} className="space-y-1 py-2">
        <div className="flex flex-wrap justify-between gap-2"><strong className="text-sm">{e.title}</strong><time className="text-xs text-ink-3">{stamp(e.end)}</time></div><p className={muted}>{e.detail}</p>
        <Link className="mr-4 text-xs underline" href={`/scenarios?at=${e.end}`}>回看当时预案</Link>
        <Link className="text-xs underline" href={`/coin/BTC?tf=1h&asOf=${e.end-HOUR}`}>查看小时 K 线</Link>
      </li>)}</ol>
    </section>
    <details className={card}><summary className="cursor-pointer font-semibold">视频位置与项目识别口径</summary>
      <p className={muted}>04:40–05:10、13:30–14:16 观察本轮试高。约 63,000 和重测高点采用 0.5% 容差。长上影占振幅至少一半且收盘在底部三分之一；吞没指前阳后阴且后者实体覆盖前者。两种形态在同一小时合并，创新高或离开高位后重新测试可再次提示。</p>
      <p className={muted}>14:36–15:22 为反弹价位测量；16:28–17:35 为后续两条路径。三日线按 UTC 固定三天合成，守低用 0.5% 容差，两次分开的回踩、EMA20 单根变化在 ±0.5% 内、阳线收过均线群且量达前 20 根中位数 1.5 倍。周线以周一 UTC 开始，零轴接近范围取收盘价的 0.5%，站稳取 DIF 连续两周大于零。以上阈值是项目对视频定性用语的具体化。</p>
      <p className={muted}>摘要只有录制日期，跟踪统一从 2026-11-27 00:00 UTC 起算。原图交易所未注明。站内按小时收盘记录，后台可开启邮件。</p>
    </details>
  </div>;
}
