"use client";

import { useEffect, useState } from "react";
import type { LiqPage } from "@/lib/liq/page";
import type { LadderRow, LiqChange, LiqZone, SideChange } from "@/lib/liq/view";
import { priceText, usdText } from "@/lib/liq/view";
import { track } from "../track";
import { Heatmap } from "./Heatmap";

type Mode = "beginner" | "pro";
const COINS = ["BTC", "ETH"] as const;
const REFRESH_MS = 60_000;
type Win = "24h" | "7d" | "30d";
/** 统计窗口：只算这段时间里新开的仓位（和 `LIQ_WINDOWS` 对应） */
const WINDOWS: [Win, string][] = [
  ["24h", "24 小时"],
  ["7d", "7 天"],
  ["30d", "30 天"],
];

const bj = (sec: number) => new Date((sec + 8 * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ");
const pct = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}%`;

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-1 rounded-full border border-line p-1 text-sm">
      {options.map(([k, label]) => (
        <button key={k} onClick={() => onChange(k)} className={`rounded-full px-3 py-1 ${value === k ? "bg-ink text-bg" : "text-ink-2"}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

function Card({ title, extra, children }: { title: React.ReactNode; extra?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="card min-w-0 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        {extra && <div className="ml-auto text-[12px] text-ink-3">{extra}</div>}
      </div>
      {children}
    </section>
  );
}

const STRENGTH_CLASS: Record<LiqZone["strength"], string> = {
  极高: "bg-ink text-bg font-medium",
  高: "bg-warn-soft text-ink",
  一般: "bg-panel-2 text-ink-3",
};
function Strength({ s }: { s: LiqZone["strength"] }) {
  return <span className={`rounded px-1.5 py-0.5 text-[11px] ${STRENGTH_CLASS[s]}`}>{s}</span>;
}

/** 清算地图页：现价上下估算的强平分布，新手一眼看出哪边“燃料”多、离得多近。 */
export function LiqView() {
  const [coin, setCoin] = useState<(typeof COINS)[number]>("BTC");
  const [mode, setMode] = useState<Mode>("beginner");
  const [win, setWin] = useState<Win>("7d");
  const [d, setD] = useState<LiqPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const m = localStorage.getItem("sl-mode");
      if (m === "pro" || m === "beginner") setMode(m);
      const q = new URLSearchParams(location.search).get("coin")?.toUpperCase();
      const c = q ?? localStorage.getItem("sl-liq-coin");
      if (c === "BTC" || c === "ETH") setCoin(c);
      const w = localStorage.getItem("sl-liq-window");
      if (w && WINDOWS.some(([k]) => k === w)) setWin(w as Win);
    } catch {}
    track("view_liq", "liq");
  }, []);

  useEffect(() => {
    let alive = true;
    setD((x) => (x?.coin === coin && x.window === win ? x : null));
    const get = () =>
      fetch(`/api/liq?coin=${coin}&window=${win}`)
        .then(async (r) => {
          const b = await r.json().catch(() => null);
          if (!r.ok || !b || b.error) throw new Error(b?.error || "清算地图暂时无法加载，请稍后再试");
          return b as LiqPage;
        })
        .then((b) => {
          if (!alive) return;
          setD(b);
          setError(null);
        })
        .catch((e) => alive && setError((e as Error).message || "加载失败"));
    get();
    const id = setInterval(() => document.visibilityState === "visible" && get(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [coin, win]);

  const save = (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  const pro = mode === "pro";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">清算地图：哪里堆着最多的爆仓单</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-3">
            上方红色是空头的强平价（价格涨到那里空头被迫买入），下方绿色是多头的强平价（跌到那里多头被迫卖出）。按持仓量变化估算，只描述，不预测方向。
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Toggle
            value={coin}
            options={COINS.map((c) => [c, c] as [typeof c, string])}
            onChange={(c) => {
              setCoin(c);
              save("sl-liq-coin", c);
            }}
          />
          <Toggle
            value={win}
            options={WINDOWS}
            onChange={(w) => {
              setWin(w);
              save("sl-liq-window", w);
            }}
          />
          <Toggle
            value={mode}
            options={[
              ["beginner", "新手模式"],
              ["pro", "专业模式"],
            ]}
            onChange={(m) => {
              setMode(m);
              save("sl-mode", m);
            }}
          />
        </div>
      </div>

      {error && !d && <div className="card p-6 text-center text-sm text-ink-2">{error}</div>}
      {!d && !error && <div className="card h-64 animate-pulse" />}
      {d && !d.ready && (
        <div className="card p-4 text-sm leading-relaxed text-ink-2">
          持仓量数据还在积累（已有 {Math.round(d.coverage.withOi / 12)} 小时，满 1 天后地图才有参考价值）。网站更新后后台会自动补最近 31 天的 5 分钟持仓量，一般几分钟内就好。
        </div>
      )}
      {d && d.ready && d.oiDays < d.real.windowHours / 24 - 0.5 && (
        <div className="card p-3 text-[13px] leading-relaxed text-ink-2">
          选的是 {d.windowLabel}，但持仓量目前只有 {d.oiDays} 天，地图按这 {d.oiDays} 天算。后台每小时从公开归档往前补，补满后自动变完整。
        </div>
      )}
      {d && (
        <>
          <Head d={d} />
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
            <Ladder d={d} pro={pro} />
            <div className="space-y-4">
              <Balance d={d} pro={pro} />
              <Zones d={d} />
            </div>
          </div>
          <Real d={d} pro={pro} />
          {d.heat && d.heat.times.length > 1 && (
            <Card
              title={`清算热力图（最近 ${d.windowLabel}）`}
              extra={`越亮 = 那个价位堆的强平越多；白线是${d.window === "30d" ? "每 4 小时" : "每小时"}收盘价`}
            >
              {pro ? (
                <Heatmap heat={d.heat} prices={d.heatPrice} price={d.price} />
              ) : (
                <details>
                  <summary className="cursor-pointer text-sm text-ink-2">展开看清算是怎么堆起来、又怎么被价格吃掉的</summary>
                  <div className="mt-3">
                    <Heatmap heat={d.heat} prices={d.heatPrice} price={d.price} />
                  </div>
                </details>
              )}
            </Card>
          )}
          <HowTo d={d} pro={pro} />
        </>
      )}
    </div>
  );
}

function Head({ d }: { d: LiqPage }) {
  return (
    <section className="card p-4">
      <div className="text-[12px] text-ink-3">
        {d.coin} 现价 {priceText(d.price)} · 统计最近 {d.windowLabel}新开的仓位 · 按 {bj(d.asOf)}（北京时间）收盘的 5 分钟 K 线 · 每 5 分钟更新
      </div>
      <p className="mt-2 text-[17px] font-semibold leading-snug">{d.headline}</p>
      <ul className="mt-2 space-y-1 text-[13px] leading-relaxed text-ink-2">
        {d.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <p className="mt-2 text-[12px] text-ink-3">{d.facts.estimate}</p>
    </section>
  );
}

/** 价格梯：上方空头（红）、下方多头（绿），条越长金额越大 */
function Ladder({ d, pro }: { d: LiqPage; pro: boolean }) {
  const span = pro ? 10 : 5;
  const rows = d.ladder.rows.filter((r) => r.p + d.ladder.rowStep > d.price * (1 - span / 100) && r.p < d.price * (1 + span / 100));
  const val = (r: LadderRow) => (r.p + d.ladder.rowStep <= d.price ? r.long : r.p > d.price ? r.short : Math.max(r.long, r.short));
  const max = Math.max(1, ...rows.map(val));
  // 每侧最大的 3 片区：在它金额最多的那一行写标签
  const top = [...[...d.zones.short].sort((a, b) => b.usd - a.usd).slice(0, 3), ...[...d.zones.long].sort((a, b) => b.usd - a.usd).slice(0, 3)];
  const labelRow = new Map<number, LiqZone>();
  for (const z of top) {
    const inZone = rows.filter((r) => r.p + d.ladder.rowStep > z.lo && r.p < z.hi);
    if (!inZone.length) continue;
    const best = inZone.reduce((a, b) => (val(b) > val(a) ? b : a));
    if (!labelRow.has(best.p)) labelRow.set(best.p, z);
  }
  return (
    <Card title="清算价格梯" extra={`现价上下 ${span}% · 每行 ${d.ladder.rowStep.toLocaleString("en-US")} 美元`}>
      <div className="space-y-px font-mono text-[11px]">
        {rows.map((r) => {
          const above = r.p > d.price;
          const below = r.p + d.ladder.rowStep <= d.price;
          const here = !above && !below;
          const v = val(r);
          const z = labelRow.get(r.p);
          return (
            <div key={r.p}>
              {here && (
                <div className="my-1 flex items-center gap-2 text-[12px] font-semibold">
                  <span className="w-[76px] shrink-0 text-right">{priceText(d.price)}</span>
                  <div className="h-px flex-1 bg-ink" />
                  <span className="w-[118px] shrink-0 sm:w-[140px]">现价</span>
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className={`w-[76px] shrink-0 text-right ${z ? "font-semibold text-ink" : "text-ink-3"}`}>{priceText(r.p)}</span>
                <div className="relative h-[14px] min-w-0 flex-1">
                  <div
                    className={`absolute inset-y-0 left-0 rounded-r ${above ? "bg-down" : below ? "bg-up" : "bg-ink-3"}`}
                    style={{ width: `${Math.max(v > 0 ? 0.6 : 0, (v / max) * 100)}%`, opacity: z ? 1 : 0.55 }}
                  />
                </div>
                <span className="flex w-[118px] shrink-0 items-center gap-1 whitespace-nowrap font-sans text-[11px] sm:w-[140px]">
                  {z && (
                    <>
                      <Strength s={z.strength} />
                      <span className="text-ink">{usdText(z.usd)}</span>
                      <span className="text-ink-3">{pct(z.distPct)}</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-3">
        红条：价格涨到这一行，估计会有这么多空头被强平；绿条：跌到这一行，估计会有这么多多头被强平。标了金额的是每边最大的几片清算区。
      </p>
    </Card>
  );
}

function sideLine(name: string, c: SideChange, pro: boolean) {
  const parts = [c.added > 0 && `新开仓 +${usdText(c.added)}`, c.swept > 0 && `被扫掉 −${usdText(c.swept)}`, c.closed > 0 && `平仓 −${usdText(c.closed)}`, pro && c.expired >= 1e4 && `过期 −${usdText(c.expired)}`].filter(Boolean);
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <span className="w-14 shrink-0 text-ink-2">{name}</span>
      <span className={`font-semibold ${c.change < 0 ? "text-down" : "text-up"}`}>
        {c.change >= 0 ? "多了 " : "少了 "}
        {usdText(Math.abs(c.change))}
      </span>
      <span className="text-[12px] text-ink-3">{parts.join("，")}</span>
    </div>
  );
}

function ChangeBlock({ c, pro }: { c: LiqChange; pro: boolean }) {
  return (
    <div className="space-y-1 text-[13px]">
      <div className="text-[12px] text-ink-3">
        过去 {c.hours} 小时（从 {bj(c.since)} 起）
      </div>
      {sideLine("空头清算", c.short, pro)}
      {sideLine("多头清算", c.long, pro)}
      {c.sweptAt && c.sweptAt.usd > 0 && (
        <div className="text-[12px] text-ink-3">
          扫掉最多的一片：{priceText(c.sweptAt.lo)}–{priceText(c.sweptAt.hi)} 的{c.sweptAt.side === "short" ? "空头" : "多头"}（约 {usdText(c.sweptAt.usd)}）
        </div>
      )}
    </div>
  );
}

/** 多空天平：上方空头 vs 下方多头，和变化的原因 */
function Balance({ d, pro }: { d: LiqPage; pro: boolean }) {
  const b = d.balance;
  const all = b.shortAbove + b.longBelow;
  const sp = all > 0 ? (b.shortAbove / all) * 100 : 50;
  const changes = pro ? d.changes : d.changes.filter((c) => c.hours === 2);
  return (
    <Card title="多空天平" extra={`现价上下 ${b.pct}%`}>
      <div className="flex items-end justify-between text-[13px]">
        <div>
          <div className="text-ink-3">上方空头清算</div>
          <div className="text-xl font-semibold text-down">{usdText(b.shortAbove)}</div>
        </div>
        <div className="text-right">
          <div className="text-ink-3">下方多头清算</div>
          <div className="text-xl font-semibold text-up">{usdText(b.longBelow)}</div>
        </div>
      </div>
      <div className="mt-2 flex h-2.5 overflow-hidden rounded-full">
        <div className="bg-down" style={{ width: `${sp}%` }} />
        <div className="flex-1 bg-up" />
      </div>
      <p className="mt-2 text-[12px] text-ink-3">
        {b.ratio == null || all === 0
          ? "附近还没有估算出清算。"
          : b.ratio >= 1
            ? `上方空头清算是下方多头的 ${b.ratio.toFixed(2)} 倍。`
            : `下方多头清算是上方空头的 ${(1 / b.ratio).toFixed(2)} 倍。`}
        哪边多只说明那边“燃料”多，不说明价格会往哪边走。
      </p>
      {changes.length > 0 && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          {changes.map((c) => (
            <ChangeBlock key={c.hours} c={c} pro={pro} />
          ))}
          <p className="text-[12px] leading-relaxed text-ink-3">
            “被扫掉”= 价格走到那里，那些仓位按估算已经爆了；“新开仓”= 持仓量增加，多出来新的强平价；“平仓”= 持仓量减少。只看总数会把这几件事混在一起。
          </p>
        </div>
      )}
    </Card>
  );
}

function Zones({ d }: { d: LiqPage }) {
  const rows = [...d.zones.short, ...d.zones.long].sort((a, b) => b.lo - a.lo);
  return (
    <Card title="关键清算区" extra="每边最多 5 片，按价格从高到低">
      {rows.length === 0 ? (
        <p className="text-sm text-ink-3">现价上下 10% 内还没有估算出清算区。</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="text-[12px] text-ink-3">
              <tr>
                <th className="py-1 text-left font-normal">价格区间</th>
                <th className="py-1 text-left font-normal">方向</th>
                <th className="py-1 text-right font-normal">金额（美元）</th>
                <th className="py-1 text-right font-normal">距现价</th>
                <th className="py-1 text-right font-normal">强度</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((z) => (
                <tr key={`${z.side}${z.lo}`} className="border-t border-line">
                  <td className="py-1.5 font-mono text-[12px]">
                    {priceText(z.lo)}–{priceText(z.hi)}
                  </td>
                  <td className={`py-1.5 ${z.side === "short" ? "text-down" : "text-up"}`}>{z.side === "short" ? "空头清算" : "多头清算"}</td>
                  <td className="py-1.5 text-right">{usdText(z.usd)}</td>
                  <td className="py-1.5 text-right">{pct(z.distPct)}</td>
                  <td className="py-1.5 text-right">
                    <Strength s={z.strength} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-[12px] text-ink-3">强度：这一片平均每档的金额是这一边平均的几倍，4 倍以上“极高”，2 倍以上“高”。</p>
    </Card>
  );
}

function Real({ d, pro }: { d: LiqPage; pro: boolean }) {
  const r = d.real;
  const max = Math.max(1, ...r.bars.map((h) => Math.max(h.long, h.short)));
  const barText = r.barSec >= 86400 ? "每天" : r.barSec > 3600 ? `每 ${r.barSec / 3600} 小时` : "每小时";
  const span = r.windowHours <= 24 ? "24 小时" : `${r.windowHours / 24} 天`;
  const tick = (t: number) => (r.barSec >= 86400 ? bj(t).slice(0, 5) : bj(t).slice(r.windowHours <= 24 ? 6 : 0));
  return (
    <Card title="真实爆仓（Binance 公开推送）" extra={r.since ? `从 ${bj(r.since / 1000)} 起采集` : undefined}>
      {!r.since ? (
        <p className="text-sm leading-relaxed text-ink-2">网站更新后开始采集真实爆仓单，几分钟后这里就会有数字。</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <div className="space-y-3">
            <table className="w-full text-[13px]">
              <thead className="text-[12px] text-ink-3">
                <tr>
                  <th className="py-1 text-left font-normal">最近</th>
                  <th className="py-1 text-right font-normal">多头爆仓</th>
                  <th className="py-1 text-right font-normal">空头爆仓</th>
                </tr>
              </thead>
              <tbody>
                {r.windows.map((w) => (
                  <tr key={w.hours} className="border-t border-line">
                    <td className="py-1.5">{w.hours > 24 ? `${w.hours / 24} 天` : `${w.hours} 小时`}</td>
                    <td className="py-1.5 text-right text-up">{usdText(w.long)}</td>
                    <td className="py-1.5 text-right text-down">{usdText(w.short)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {r.biggest.length > 0 && (
              <div className="text-[12px] text-ink-3">
                {span}最大的几笔：
                {r.biggest.map((o) => (
                  <div key={o.t + o.usd} className="flex gap-2">
                    <span>{bj(o.t / 1000)}</span>
                    <span className={o.side === "long" ? "text-up" : "text-down"}>{o.side === "long" ? "多头" : "空头"}</span>
                    <span>@ {priceText(o.price)}</span>
                    <span className="ml-auto text-ink-2">{usdText(o.usd)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div>
            <div className="mb-1 text-[12px] text-ink-3">
              最近 {span}{barText}（上：空头爆仓，下：多头爆仓）
              {r.since && r.since > (d.asOf - r.windowHours * 3600) * 1000 ? `；从 ${bj(r.since / 1000)} 才开始采集，之前是空的` : ""}
            </div>
            <div className="flex h-28 items-stretch gap-px">
              {r.bars.map((h) => (
                <div key={h.t} className="flex flex-1 flex-col" title={`${bj(h.t)} 多 ${usdText(h.long)} / 空 ${usdText(h.short)}`}>
                  <div className="flex flex-1 items-end">
                    <div className="w-full rounded-t-sm bg-down" style={{ height: `${(h.short / max) * 100}%` }} />
                  </div>
                  <div className="h-px bg-line" />
                  <div className="flex flex-1 items-start">
                    <div className="w-full rounded-b-sm bg-up" style={{ height: `${(h.long / max) * 100}%` }} />
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-1 flex justify-between text-[11px] text-ink-3">
              <span>{tick(r.bars[0].t)}</span>
              <span>{tick(r.bars[r.bars.length - 1].t)}</span>
            </div>
          </div>
        </div>
      )}
      <p className="mt-2 text-[12px] text-ink-3">{d.facts.realLower}</p>
      {pro && d.calib && (
        <p className="mt-1 text-[12px] text-ink-3">
          估算准不准：最近 {d.calib.hours} 小时估算爆掉 {usdText(d.calib.est)}，真实推送 {usdText(d.calib.real)}，每小时的相关系数 {d.calib.corr == null ? "（样本还不够）" : d.calib.corr.toFixed(2)}。
        </p>
      )}
    </Card>
  );
}

function HowTo({ d, pro }: { d: LiqPage; pro: boolean }) {
  return (
    <Card title="这一页怎么看">
      <ol className="list-decimal space-y-1 pl-5 text-[13px] leading-relaxed text-ink-2">
        <li>先看价格梯：上下哪边离现价近、条又长，那就是附近最大的一片“燃料”。</li>
        <li>再看天平和 2 小时变化：一边变少了，是被价格扫掉的，还是有人平仓走了；一边变多了，说明有新仓位开进来。</li>
        <li>价格真的走到一片清算区时，看下面的真实爆仓有没有放大，确认那里的仓位确实被打掉了。</li>
      </ol>
      <div className="mt-3 space-y-1 text-[12px] leading-relaxed text-ink-3">
        <p>常见误区：清算区不是支撑阻力，也不是一定会被打到的目标；扫完之后可能反转，也可能继续。{d.facts.noForecast}</p>
        <p>{d.facts.oneExchange}</p>
        {pro && (
          <p>
            口径：每根 5 分钟 K 线持仓量增加时，新开的多、空按杠杆 {d.rules.tiers.map((t) => `${t.lev} 倍 ${Math.round(t.w * 100)}%`).join("、")}（假设）在典型价开仓，强平价 = 开仓价 ×（1 ∓ 1/杠杆 ± 维持保证金率 {d.rules.mmr * 100}%）；之后 K 线影线碰到就算爆掉；持仓量减少按比例平仓；只算最近 {d.windowLabel}里新开的仓位（更早的当作已经平掉，这一档持仓量实际覆盖 {d.oiDays} 天）。算这一份用了 {d.ms} 毫秒，持仓量覆盖 {d.coverage.withOi}/{d.coverage.bars} 根。
          </p>
        )}
      </div>
    </Card>
  );
}
