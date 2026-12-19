"use client";

import { useEffect, useState } from "react";
import type { ChanSimPage, ProductView, SignalRow } from "@/lib/chansim";
import { CHANSIM_FACTS, type AccountView, type SimTrade } from "@/lib/ta/chansim";
import { track } from "../track";

type Mode = "beginner" | "pro";
const COINS = ["BTC", "ETH"] as const;
const REFRESH_MS = 60_000;
const TFS: ["15m" | "1h" | "4h", string][] = [
  ["15m", "15 分钟"],
  ["1h", "1 小时"],
  ["4h", "4 小时"],
];

/** 和缠论页一样按浏览器所在时区显示，方便对照 */
const tm = (sec: number) => new Date(sec * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const px = (v: number) => (Number.isFinite(v) ? v.toLocaleString("en-US", { maximumFractionDigits: v >= 1000 ? 1 : 2 }) : "—");
const sgn = (x: number, d = 2) => (Number.isFinite(x) ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}` : "—");
const usd = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(0)}U`;
const lateText = (sec: number) => (sec >= 86400 ? `${Math.round(sec / 86400)} 天` : `${Math.round(sec / 3600)} 小时`);
const tone = (x: number) => (x > 0 ? "text-up" : x < 0 ? "text-down" : "text-ink-2");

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

function AcctRow({ label, a }: { label: string; a: AccountView }) {
  return (
    <div className="flex items-baseline gap-2 border-t border-line py-1.5 text-[13px] first:border-t-0">
      <span className="w-24 shrink-0 text-ink-3">{label}</span>
      <span className={`w-16 shrink-0 font-semibold tabular-nums ${tone(a.pnl)}`}>{usd(a.pnl)}</span>
      <span className="min-w-0 text-[12px] text-ink-3">
        {a.trades ? `${a.trades} 笔，赚 ${a.wins} 笔` : "没有平仓的单"}
        {a.openR != null && ` · 还拿着一笔（${sgn(a.openR)}R）`}
      </span>
    </div>
  );
}

function TradeLine({ t }: { t: SimTrade }) {
  return (
    <tr className="border-t border-line">
      <td className="py-1 pr-2 whitespace-nowrap">
        <span className={t.side === 1 ? "text-up" : "text-down"}>{t.side === 1 ? "多" : "空"}</span> {t.type}
      </td>
      <td className="py-1 pr-2 whitespace-nowrap tabular-nums">{tm(t.entryT)} 进 {px(t.entry)}</td>
      <td className="py-1 pr-2 whitespace-nowrap tabular-nums">止损 {px(t.stop)}</td>
      <td className="py-1 pr-2 whitespace-nowrap tabular-nums">{t.open ? "还拿着" : `${tm(t.exitT)} ${t.why}`}</td>
      <td className={`py-1 text-right tabular-nums ${tone(t.r)}`}>{sgn(t.r)}R</td>
    </tr>
  );
}

function ProductCard({ v, pro }: { v: ProductView; pro: boolean }) {
  const { product: p, facts: f } = v;
  return (
    <Card
      title={
        <>
          {p.name}
          <span className={`ml-2 rounded px-1.5 py-0.5 align-middle text-[11px] font-normal ${p.candidate ? "bg-warn-soft text-ink" : "bg-panel-2 text-ink-3"}`}>{p.candidate ? "候选 · 未达标" : "事先定的规则"}</span>
        </>
      }
    >
      <p className="text-[12px] leading-relaxed text-ink-2">{p.rule}</p>
      <div className="mt-3">
        <div className="mb-1 text-[12px] text-ink-3">1000U、每笔最多亏 1%（10U 起，复利）：</div>
        {v.windows.map((w) => (
          <AcctRow key={w.label} label={w.label} a={w.acct} />
        ))}
      </div>
      {v.open && (
        <div className="mt-2 rounded-lg bg-panel-2 p-2 text-[12px] leading-relaxed">
          正拿着：{v.open.side === 1 ? "多" : "空"}（{v.open.type}），{tm(v.open.entryT)} 在 {px(v.open.entry)} 进，止损 {px(v.open.stop)}，现在 <span className={tone(v.open.r)}>{sgn(v.open.r)}R</span>
        </div>
      )}
      <div className="mt-3 rounded-lg border border-line p-2 text-[12px] leading-relaxed text-ink-2">
        <span className="font-medium text-ink">2020 年起的回测：</span>每笔平均 {sgn(f.perTrade)}R（同方向、同止损的随机入场 {sgn(f.random)}R），约每周 {f.perWeek} 笔，胜率 {f.winRate}%，盈亏比 {f.payoff}；任意一个月赚钱的比例 {f.monthUp}%。{f.total}。结论：{f.verdict}。
      </div>
      {pro && v.trades.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[12px] text-ink-3">最近 {v.trades.length} 笔</summary>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full text-[12px]">
              <tbody>
                {v.trades.map((t) => (
                  <TradeLine key={`${t.entryT}${t.type}`} t={t} />
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </Card>
  );
}

function SignalTable({ rows, pro }: { rows: SignalRow[]; pro: boolean }) {
  if (!rows.length) return <p className="text-[13px] text-ink-3">这段时间还没有出现买卖点。</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[12px]">
        <thead className="text-ink-3">
          <tr className="text-left">
            <th className="py-1 pr-2 font-normal">买卖点</th>
            <th className="py-1 pr-2 font-normal">缠论页上写的</th>
            <th className="py-1 pr-2 font-normal">第一次出现时</th>
            <th className="py-1 pr-2 font-normal">差多少</th>
            <th className="py-1 pr-2 font-normal">后来</th>
            {pro && <th className="py-1 font-normal">模拟里</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.seenT}${r.type}`} className="border-t border-line align-top">
              <td className={`py-1.5 pr-2 whitespace-nowrap font-medium ${r.side === 1 ? "text-up" : "text-down"}`}>
                {r.type}
                {r.late && <div className="mt-0.5 w-fit rounded bg-warn-soft px-1 text-[10px] font-normal text-ink">事后补出</div>}
              </td>
              <td className="py-1.5 pr-2 whitespace-nowrap tabular-nums">
                {px(r.pointPrice)}
                <div className="text-ink-3">{tm(r.pointT)}</div>
              </td>
              <td className="py-1.5 pr-2 whitespace-nowrap tabular-nums">
                {px(r.seenPrice)}
                <div className="text-ink-3">{tm(r.seenT)} 收盘</div>
              </td>
              <td className={`py-1.5 pr-2 whitespace-nowrap tabular-nums ${r.late || r.gapPct > 0 ? "text-warn" : "text-ink-2"}`}>
                {r.late ? `端点后 ${lateText(r.seenT - r.pointT)}才出现` : r.gapPct > 0 ? `已走开 ${r.gapPct.toFixed(2)}%` : `${sgn(r.gapPct)}%`}
              </td>
              <td className="py-1.5 pr-2 whitespace-nowrap">{r.goneT ? <span className="text-down">{tm(r.goneT)} 消失</span> : <span className="text-ink-3">还在</span>}</td>
              {pro && <td className="py-1.5 text-ink-3">{r.traded ? <span className="text-ink">开仓</span> : r.skip ?? "—"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 缠论实盘模拟页：按买卖点第一次出现时的价格照做，看真实结果。不是交易信号。 */
export function ChanSimView() {
  const [coin, setCoin] = useState<(typeof COINS)[number]>("BTC");
  const [mode, setMode] = useState<Mode>("beginner");
  const [tf, setTf] = useState<"15m" | "1h" | "4h">("1h");
  const [d, setD] = useState<ChanSimPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const m = localStorage.getItem("sl-mode");
      if (m === "pro" || m === "beginner") setMode(m);
      const q = new URLSearchParams(location.search).get("coin")?.toUpperCase();
      const c = q ?? localStorage.getItem("sl-chansim-coin");
      if (c === "BTC" || c === "ETH") setCoin(c);
    } catch {}
    track("view_chansim", "chansim");
  }, []);

  useEffect(() => {
    let alive = true;
    setD((x) => (x?.coin === coin ? x : null));
    const get = () =>
      fetch(`/api/chansim?coin=${coin}`)
        .then(async (r) => {
          const b = await r.json().catch(() => null);
          if (!r.ok || !b || b.error) throw new Error(b?.error || "缠论模拟暂时无法加载，请稍后再试");
          return b as ChanSimPage;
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
  }, [coin]);

  const save = (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  const pro = mode === "pro";
  const rows = d?.signals[tf] ?? [];
  const gone = rows.filter((r) => r.goneT).length;
  const late = rows.filter((r) => r.late).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">缠论实盘模拟：照着买卖点做，真实结果是多少</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-3">
            和缠论页同一套算法，但每根 K 线收盘时只用当时已有的数据重算，按买卖点<b>第一次出现</b>时的价格模拟。这页是让你看清效果，不是交易信号。
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Toggle
            value={coin}
            options={COINS.map((c) => [c, c] as [typeof c, string])}
            onChange={(c) => {
              setCoin(c);
              save("sl-chansim-coin", c);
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

      <div className="card border-warn p-4 text-[13px] leading-relaxed">
        <div className="font-semibold">先说结论</div>
        <p className="mt-1 text-ink-2">
          按第一次出现时的价格去做，2020 年以来 BTC 和 ETH 试了 {CHANSIM_FACTS.rows} 种组合（周期、买卖点类别、大级别同向、三种离场），没有一种能稳定赚钱、又比随机入场好。下面三套规则是事先定好的，照做的结果每 15 分钟更新一次，赚亏都如实显示。
        </p>
      </div>

      {error && !d && <div className="card p-6 text-center text-sm text-ink-2">{error}</div>}
      {!d && !error && <div className="card h-64 animate-pulse" />}

      {d && (
        <>
          <div className="grid gap-4 lg:grid-cols-3">
            {d.products.map((v) => (
              <ProductCard key={v.product.id} v={v} pro={pro} />
            ))}
          </div>
          <p className="text-[12px] leading-relaxed text-ink-3">
            “线索”是回测里最好的一行之一，是从 138 行里事后挑出来的，只在 BTC 上好、ETH 上反而差，所以只当候选。它从 {new Date(d.forwardFrom * 1000).toLocaleDateString("zh-CN")} 起的结果不在回测里，攒够几个月再看是否成立。
          </p>

          <Card
            title="最近出现的买卖点：缠论页上写的 vs 当时真能看到的"
            extra={<Toggle value={tf} options={TFS} onChange={setTf} />}
          >
            <SignalTable rows={rows} pro={pro} />
            <p className="mt-2 text-[12px] leading-relaxed text-ink-3">
              最近 {rows.length} 个点里有 {gone} 个后来从图上消失了（价格再创新低 / 新高，点就挪走）{late > 0 && `，${late} 个是端点早已过去、窗口挪动后才“补”出来的（模拟里不做）`}。缠论页只显示留下来的，所以看着准。
            </p>
          </Card>

          <Card title="为什么缠论页上的买卖点看着很准">
            <ol className="list-decimal space-y-1.5 pl-5 text-[13px] leading-relaxed text-ink-2">
              <li>点标在最低（最高）那根 K 线上，可要等后面 1 根左右才出现，出现时价格已经走开了约 1 倍 ATR，你拿不到页面上写的那个价。</li>
              <li>出现之后还会挪：再创新低，点就挪到新低，原来那个从列表里消失。回测里{CHANSIM_FACTS.repaint.split("；")[1]}。</li>
              <li>缠论页只拿最近 600 根算，窗口一挪，笔和中枢重新划分，几天前的点会被“补”出来。例子：{CHANSIM_FACTS.example}。</li>
            </ol>
          </Card>

          {pro && (
            <Card title="口径">
              <ul className="list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-ink-3">
                <li>每根 K 线收盘后，用最近 {d.rules.window} 根已收盘 K 线跑缠论页同一份算法；端点在最近 {d.rules.fresh} 根内的新点记为“这一根出现”，下一根开盘入场。</li>
                <li>止损在端点外 {d.rules.bufAtr} 倍 ATR(14)，离入场 {d.rules.minRiskAtr}–{d.rules.maxRiskAtr} 倍 ATR 才做；同一根先算止损，跳空按开盘价成交；来回成本 {(d.rules.cost * 100).toFixed(2)}% 加持仓期资金费。</li>
                <li>大级别同向 = 大级别（15 分钟看 1 小时、1 小时看 4 小时、4 小时看日线）最近一个已出现的买卖点是同方向；一套规则同一时间只拿一笔。</li>
                <li>账户：1000U 起，每笔按止损距离开仓、打到止损亏当时余额的 1%，复利；“还拿着”的按最新收盘算浮盈。</li>
                <li>回测：BTC / ETH 永续 2020-01 起，对同方向、同止损、同离场的随机入场，最近 12 个月为样本外（研究 E52）。</li>
                <li>按最新收盘 {tm(d.asOf)} 计算，现价 {px(d.price)}。</li>
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
