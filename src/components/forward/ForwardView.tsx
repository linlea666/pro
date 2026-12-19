"use client";

import { useEffect, useState } from "react";
import type { ForwardPage, ForwardRecent, ForwardRuleView } from "@/lib/server/forward";
import { RULE_GROUPS } from "@/lib/forward/collect";
import { VERDICT_TEXT, type FwdVerdict } from "@/lib/forward/settle";
import { track } from "../track";

type Mode = "beginner" | "pro";
const REFRESH_MS = 5 * 60_000;
const RANGES: [string, string][] = [
  ["0", "全部"],
  ["90", "最近 90 天"],
  ["30", "最近 30 天"],
  ["7", "最近 7 天"],
];

const tm = (sec: number) => new Date(sec * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const day = (sec: number) => new Date(sec * 1000).toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" });
const px = (v: number) => (Number.isFinite(v) ? v.toLocaleString("en-US", { maximumSignificantDigits: 6 }) : "—");
const sgn = (x: number | null, d = 2) => (x == null || !Number.isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}`);
const tone = (x: number | null) => (x == null ? "text-ink-3" : x > 0 ? "text-up" : x < 0 ? "text-down" : "text-ink-2");
const pct = (x: number | null) => (x == null ? "—" : `${Math.round(x * 100)}%`);

const VERDICT_TONE: Record<FwdVerdict, string> = {
  few: "border-line text-ink-3",
  better: "border-up/40 text-up",
  worse: "border-down/40 text-down",
  same: "border-line text-ink-2",
};

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1 rounded-full border border-line p-1 text-sm">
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

function Badge({ r, minN }: { r: ForwardRuleView; minN: number }) {
  const text = r.verdict === "few" ? `样本不足（${r.edgeN}/${minN}）` : VERDICT_TEXT[r.verdict];
  return <span className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] ${VERDICT_TONE[r.verdict]}`}>{text}</span>;
}

/** 手机上：每条规则两行，结论放在名字旁边，不用横着滑 */
function RuleList({ rows, pro, minN }: { rows: ForwardRuleView[]; pro: boolean; minN: number }) {
  return (
    <div className="sm:hidden">
      {rows.map((r) => (
        <div key={r.rule} className="border-t border-line py-2 text-[13px] first:border-t-0 first:pt-0">
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1">{r.name}</span>
            <Badge r={r} minN={minN} />
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] tabular-nums text-ink-3">
            <span>
              {r.done}/{r.live} 笔
            </span>
            <span>胜率 {pct(r.win)}</span>
            <span>
              照做 <span className={tone(r.follow)}>{r.follow == null ? "—" : `${sgn(r.follow)}R`}</span>
            </span>
            <span>
              比随机 <span className={tone(r.edge)}>{sgn(r.edge)}</span>
            </span>
            <span>
              1000U → <span className={tone(r.equity - 1000)}>{Math.round(r.equity)}</span>
            </span>
            {pro && (
              <span>
                2R <span className={tone(r.r2)}>{r.r2 == null ? "—" : sgn(r.r2)}</span> · BTC <span className={tone(r.edgeBtc)}>{sgn(r.edgeBtc)}</span> / ETH{" "}
                <span className={tone(r.edgeEth)}>{sgn(r.edgeEth)}</span> · t {r.edgeT == null ? "—" : r.edgeT.toFixed(1)}
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function RuleTable({ rows, pro, minN }: { rows: ForwardRuleView[]; pro: boolean; minN: number }) {
  return (
    <div className="-mx-1 hidden overflow-x-auto px-1 sm:block">
      <table className="w-full min-w-[560px] text-[13px]">
        <thead>
          <tr className="text-left text-[12px] text-ink-3">
            <th className="py-1 pr-2 font-normal">规则</th>
            <th className="py-1 pr-2 text-right font-normal">笔数</th>
            <th className="py-1 pr-2 text-right font-normal">胜率</th>
            <th className="py-1 pr-2 text-right font-normal">照做每笔</th>
            {pro && <th className="py-1 pr-2 text-right font-normal">固定 2R</th>}
            <th className="py-1 pr-2 text-right font-normal">比随机</th>
            {pro && <th className="py-1 pr-2 text-right font-normal">BTC / ETH</th>}
            {pro && <th className="py-1 pr-2 text-right font-normal">t</th>}
            <th className="py-1 pr-2 text-right font-normal">1000U</th>
            <th className="py-1 text-right font-normal">结论</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.rule} className="border-t border-line align-top">
              <td className="py-1.5 pr-2">{r.name}</td>
              <td className="py-1.5 pr-2 text-right tabular-nums whitespace-nowrap" title="实时记录里走完的 / 实时 / 全部（含补记）">
                {r.done}
                <span className="text-ink-3">
                  /{r.live}
                  {pro && r.n > r.live ? `（补记 ${r.n - r.live}）` : ""}
                </span>
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{pct(r.win)}</td>
              <td className={`py-1.5 pr-2 text-right tabular-nums ${tone(r.follow)}`}>{r.follow == null ? "—" : `${sgn(r.follow)}R`}</td>
              {pro && <td className={`py-1.5 pr-2 text-right tabular-nums ${tone(r.r2)}`}>{r.r2 == null ? "—" : `${sgn(r.r2)}R`}</td>}
              <td className={`py-1.5 pr-2 text-right tabular-nums ${tone(r.edge)}`}>{r.edge == null ? "—" : sgn(r.edge)}</td>
              {pro && (
                <td className="py-1.5 pr-2 text-right tabular-nums whitespace-nowrap">
                  <span className={tone(r.edgeBtc)}>{sgn(r.edgeBtc)}</span> / <span className={tone(r.edgeEth)}>{sgn(r.edgeEth)}</span>
                </td>
              )}
              {pro && <td className="py-1.5 pr-2 text-right tabular-nums text-ink-2">{r.edgeT == null ? "—" : r.edgeT.toFixed(1)}</td>}
              <td className={`py-1.5 pr-2 text-right tabular-nums ${tone(r.equity - 1000)}`}>{Math.round(r.equity)}</td>
              <td className="py-1.5 text-right">
                <Badge r={r} minN={minN} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecentList({ rows }: { rows: ForwardRecent[] }) {
  if (!rows.length) return <p className="text-[13px] text-ink-3">还没有记录。服务器每根 15 分钟收盘后会自动记。</p>;
  return (
    <div>
      {rows.map((x, i) => (
        <div key={`${x.rule}-${x.coin}-${x.t}-${x.dir}-${i}`} className="flex items-baseline gap-2 border-t border-line py-1.5 text-[13px] first:border-t-0">
          <span className="w-[5.5rem] shrink-0 tabular-nums text-ink-3">{tm(x.t)}</span>
          <span className="min-w-0 flex-1">
            <span className="mr-1">{x.coin}</span>
            <span className={x.dir === 1 ? "text-up" : "text-down"}>{x.dir === 1 ? "多" : "空"}</span> {x.name}
            {x.size < 1 && <span className="ml-1 text-[11px] text-ink-3">半仓</span>}
            {x.late && <span className="ml-1 text-[11px] text-ink-3">补记</span>}
            <span className="block text-[12px] tabular-nums text-ink-3">
              入场 {px(x.entry)}
              {x.stop != null && ` · 止损 ${px(x.stop)}`}
            </span>
          </span>
          <span className={`shrink-0 tabular-nums ${tone(x.follow)}`}>{x.follow == null ? <span className="text-ink-3">进行中</span> : `${sgn(x.follow)}R`}</span>
        </div>
      ))}
    </div>
  );
}

export function ForwardView() {
  const [mode, setMode] = useState<Mode>("beginner");
  const [range, setRange] = useState("0");
  const [data, setData] = useState<ForwardPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const m = localStorage.getItem("sl-mode");
      if (m === "pro" || m === "beginner") setMode(m);
      const r = localStorage.getItem("sl-forward-range");
      if (r && RANGES.some(([k]) => k === r)) setRange(r);
    } catch {
      // storage blocked: defaults
    }
    track("view_forward", "forward");
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/forward?days=${range}`)
        .then(async (res) => {
          const j = await res.json();
          if (!res.ok) throw new Error(j.error ?? "加载失败");
          return j as ForwardPage;
        })
        .then((j) => {
          if (!alive) return;
          setData(j);
          setError(null);
        })
        .catch((e: Error) => alive && setError(e.message));
    load();
    const id = setInterval(() => document.visibilityState === "visible" && load(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [range]);

  const save = (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      // ignore
    }
  };
  const pro = mode === "pro";
  const rows = data?.rows ?? [];
  const judged = rows.filter((r) => r.verdict !== "few");
  const better = judged.filter((r) => r.verdict === "better");
  const worse = judged.filter((r) => r.verdict === "worse");

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-4 py-5">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight">前瞻成绩单</h1>
          <div className="ml-auto flex flex-wrap gap-2">
            <Toggle
              value={range}
              options={RANGES}
              onChange={(r) => {
                setRange(r);
                save("sl-forward-range", r);
              }}
            />
            <Toggle
              value={mode}
              options={[
                ["beginner", "新手"],
                ["pro", "专业"],
              ]}
              onChange={(m) => {
                setMode(m);
                save("sl-mode", m);
              }}
            />
          </div>
        </div>
        <p className="text-[14px] text-ink-2">
          网站各处给出的交易信号，在 K 线收盘那一刻就记下入场和止损，记下后不能修改；之后按真实走势结算。这里只有上线以后发生的，不是回测，也不是开仓信号。
        </p>
        {data && (
          <p className="text-[12px] text-ink-3">
            {data.firstT ? `从 ${day(data.firstT)} 开始记录` : "还没有记录"} · 共 {data.totals.n} 条（实时 {data.totals.live}，已走完 {data.totals.done}）· {data.totals.rules} 条规则
            {data.last && ` · 最近一次记录：${tm(data.last.closeSec)} 收盘${data.last.errors.length ? `（${data.last.errors.length} 处没算出来）` : ""}`}
          </p>
        )}
      </header>

      {error && <div className="card p-4 text-[14px] text-down">{error}</div>}
      {!data && !error && <div className="card p-4 text-[14px] text-ink-3">正在计算…</div>}

      {data && (
        <>
          <Card title="先说结论">
            <div className="space-y-2 text-[14px] leading-relaxed">
              {judged.length === 0 ? (
                <p>
                  还在攒样本。每条规则至少要有 {data.minN} 笔实时记录、并且走完，才给初步结论；就算够了，也要跨过几个月、上涨和下跌都经历过，才能当真。
                </p>
              ) : (
                <p>
                  {judged.length} 条规则样本够了：{better.length} 条暂时好于随机，{worse.length} 条暂时比随机差，其余 {judged.length - better.length - worse.length} 条和随机分不开。
                  {better.length > 0 && ` 好于随机的：${better.map((r) => r.name).join("、")}。`}
                </p>
              )}
              <p className="text-[13px] text-ink-3">
                “暂时”的意思：10 个币走势高度相关，又多在同一段行情里，样本看着多，实际独立的证据少。要上线成为规则，仍要按研究标准：比随机好 0.1R 以上，BTC / ETH、前后两段方向一致。
              </p>
            </div>
          </Card>

          <Card title="重点看这几条" extra="回测里有线索的，和它们的对照">
            <div className="space-y-2">
              {data.focus.map((f) => (
                <div key={f.rule} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line pt-2 text-[13px] first:border-t-0 first:pt-0">
                  <span className="min-w-[10rem] font-medium">{f.row?.name ?? f.rule}</span>
                  {f.row ? (
                    <>
                      <span className="tabular-nums text-ink-2">
                        {f.row.done} 笔走完 · 照做 <span className={tone(f.row.follow)}>{f.row.follow == null ? "—" : `${sgn(f.row.follow)}R`}</span> · 比随机{" "}
                        <span className={tone(f.row.edge)}>{sgn(f.row.edge)}</span> · 1000U → <span className={tone(f.row.equity - 1000)}>{Math.round(f.row.equity)}</span>
                      </span>
                      <Badge r={f.row} minN={data.minN} />
                    </>
                  ) : (
                    <span className="text-ink-3">还没有出现过</span>
                  )}
                  <span className="basis-full text-[12px] text-ink-3">{f.why}</span>
                </div>
              ))}
            </div>
          </Card>

          {RULE_GROUPS.map((g) => {
            const list = rows.filter((r) => r.group === g);
            if (!list.length) return null;
            const fold = !pro && g === "信号与指标";
            const shown = fold ? [...list].sort((a, b) => b.done - a.done).slice(0, 8) : list;
            return (
              <Card key={g} title={g} extra={`${list.length} 条规则`}>
                <RuleList rows={shown} pro={pro} minN={data.minN} />
                <RuleTable rows={shown} pro={pro} minN={data.minN} />
                {fold && list.length > shown.length && <p className="mt-2 text-[12px] text-ink-3">只列了走完最多的 8 条，切到专业模式看全部 {list.length} 条。</p>}
              </Card>
            );
          })}

          <Card title="最近记下的" extra={`最新 ${pro ? data.recent.length : Math.min(15, data.recent.length)} 条`}>
            <RecentList rows={pro ? data.recent : data.recent.slice(0, 15)} />
          </Card>

          <Card title="这页怎么算">
            <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-ink-2">
              <li>
                <b>记录</b>：每根 15 分钟 K 线收盘后约 1 分钟，取页面当时给出的结果（盯盘、交易计划、裸 K、缠论模拟、信号和指标翻转、红绿灯变色、大涨大跌之后、放量冲击），记下入场、止损和仓位。
                服务停过、往回补上的记为“补记”，不进统计。
              </li>
              <li>
                <b>照做每笔</b>：有止损的，按页面的拿法——跟着新的结构点移动认错位，结果以止损距离为 1R；没有止损的，持有固定根数（15 分钟 {data.hold["15m"]} 根、1 小时 {data.hold["1h"]} 根、4 小时 {data.hold["4h"]} 根、日线 {data.hold["1d"]} 根），1R = 1 倍 ATR。都扣来回 0.15% 成本。
              </li>
              <li>
                <b>比随机</b>：同样持有固定根数，减去同一个币、同一周期、同一方向在前后 30 天里随便哪根进场的平均（按 ATR 计）。大跌的月份随手做空也赚，看这一列才知道规则本身有没有用。
              </li>
              <li>
                <b>1000U</b>：每笔冒账户 1% 的险（半仓 0.5%），复利，按离场先后算。多个币同时开的单会叠在一起，实际同时持仓可能比 1% 多。
              </li>
              <li>
                <b>结论</b>：少于 {data.minN} 笔为“样本不足”；比随机至少好 0.1 且 t ≥ 2、BTC 和 ETH 都不为负，才叫“暂时好于随机”；t ≤ −2 为“暂时比随机差”。
              </li>
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
