"use client";

import { useEffect, useState } from "react";
import type { RangeStateView } from "@/lib/range/view";
import { bj, type Mode } from "./range-ui";

type Split = "all" | "train" | "valid" | "test";
type Stats = { n: number; winRate?: number | null; meanR?: number | null; controlR?: number | null; edgeR?: number | null; t?: number | null; bootCi?: (number | null)[] | null; maxDrawdownPct?: number | null; profitFactor?: number | null; totalPct?: number | null; fundingMissing?: number; maeMeanPct?: number | null; mfeMeanPct?: number | null };
type WarnT = { issued: number; hit: number; wrong: number; timeout: number; censored: number; cancelled: number; timedAccuracy: number | null; timedCi: number[] | null; conditional: number | null; conditionalCi: number[] | null; coverage: number | null; leadMedian: number | null; exploratory: boolean; up: { n: number; timed: number | null }; down: { n: number; timed: number | null } };
type DirCell = { n: number; predicted: number; correct: number; missing: number; abstain: number; rate: number | null; ci: number[] | null; coverage: number | null; pairedN: number; pairedDiff: number | null };
type Report = {
  bars: number;
  from: number;
  to: number;
  cuts: { valid: number; test: number; purgeBars: number };
  cost: { feePct: number; slipPct: number; fundingFrom: number | null };
  boxes: { all: number; closed: number; censored: number; up: number; down: number; fixedEligible: number };
  majority: { trainUpShare: number | null; dir: number | null; hit: Record<Split, number | null> };
  direction: Record<Split, Record<string, Record<"initial" | "fixed" | "prior", DirCell>>>;
  warnings: Record<Split, Record<"J0" | "J0t" | "LUX", WarnT>>;
  lux: { boxes: number; finalColour: number | null; prior: number | null };
  trades: Record<"J0" | "J0t" | "LUX", Record<"all" | "train" | "valid" | "test" | "firstHalf" | "secondHalf", Stats>>;
  modelTrades: Record<string, Record<"all" | "test" | "firstHalf" | "secondHalf", Stats>>;
  experiment: { id: string; commit: string; dataHash: string; configHash: string; algorithmVersion: string; createdAt: string };
};
type Run = { id: string; createdAt: number; params: { coin: string; tf: string; feePct?: number; slipPct?: number } };

const MODELS = ["A", "B", "C", "D", "M2t", "M2", "M3", "M4", "M4p", "M5", "M7", "M8", "M9", "M10", "M11"];
const SPLIT_NAME: Record<Split, string> = { all: "全部", train: "训练 60%", valid: "验证 20%", test: "测试 20%（样本外）" };
const v = (x: number | null | undefined, unit = "") => (x == null ? "—" : `${x}${unit}`);
const ciText = (c: (number | null)[] | null | undefined) => (c ? `[${c[0]}, ${c[1]}]` : "");

/** 项目统一标准的单币部分：≥ 0.1R、t ≥ 2、前后两半和测试段同号；还要 BTC / ETH 同向和整页多重比较校正，这里只能标“单币达线” */
function verdict(s: Stats | undefined, h1: Stats | undefined, h2: Stats | undefined, te: Stats | undefined): string {
  if (!s || s.n < 30 || s.edgeR == null) return "样本不足";
  const pos = (x?: Stats) => x?.edgeR != null && x.edgeR > 0;
  if (s.edgeR >= 0.1 && (s.t ?? 0) >= 2 && pos(h1) && pos(h2) && pos(te)) return "单币达线（还要另一币同向）";
  if (s.edgeR <= -0.1 && (s.t ?? 0) <= -2) return "比随机差";
  return "未达标";
}

export function ResearchTab({ coin, tf }: { coin: string; tf: string; state: RangeStateView; mode?: Mode }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [running, setRunning] = useState(false);
  const [id, setId] = useState<string | null>(null);
  const [rep, setRep] = useState<Report | null>(null);
  const [split, setSplit] = useState<Split>("all");
  const [msg, setMsg] = useState<string | null>(null);

  const loadRuns = () =>
    fetch(`/api/indicators/backtests?coin=${coin}&tf=${tf}`)
      .then((r) => r.json())
      .then((b: { runs: Run[]; running: boolean }) => {
        setRuns(b.runs);
        setRunning(b.running);
        setId((cur) => (cur && b.runs.some((r) => r.id === cur) ? cur : (b.runs[0]?.id ?? null)));
      })
      .catch(() => setRuns([]));
  useEffect(() => {
    setRep(null);
    setId(null);
    loadRuns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coin, tf]);
  useEffect(() => {
    setRep(null);
    if (!id) return;
    fetch(`/api/indicators/backtests/${id}`)
      .then((r) => r.json())
      .then((b: { report?: Report }) => setRep(b.report ?? null));
  }, [id]);

  const start = async () => {
    setMsg(null);
    const r = await fetch("/api/indicators/backtests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ coin, tf }) });
    const b = await r.json().catch(() => ({}));
    setMsg(r.ok ? b.message : r.status === 401 || r.status === 403 ? "发起回测要先登录后台（管理员）。下面的报告人人可看。" : (b.error ?? "发起失败"));
    if (r.ok) setTimeout(loadRuns, 20_000);
  };

  return (
    <div className="space-y-4">
      <div className="card space-y-2 p-4 text-[13px] leading-relaxed text-ink-2">
        <p>
          研究页和实时页用同一个引擎、同一批已收盘 K 线。方向任务在<b>同一批 R0 箱体、同一时点</b>比较各模型；预警按“首次冻结、之后 {10} 根内收盘越界”结算，超时算没中，数据到头还没结算的算删失（不算失败）。可执行回测：预警收盘后下一根开盘进、结算 / 取消观察 / 突破后下一根开盘出，扣手续费、双边滑点和实际资金费；对照是同币同周期、同方向、同持有根数的随机入场（R = 入场时 1 倍 ATR）。
        </p>
        <p className="text-ink-3">
          “破前一根”和 LuxAlgo 的“最终云颜色”是事后诊断，不是可执行的预测；原版作者自述的 15/16 不作为验收依据。足迹模型（M2–M11、J0）只有逐笔数据覆盖的那一段，样本很少，一律当探索性看。
        </p>
      </div>

      <div className="card flex flex-wrap items-center gap-2 p-3 text-[12px]">
        <span className="text-ink-3">实验：</span>
        {runs === null && <span className="text-ink-3">读取中…</span>}
        {runs?.length === 0 && <span className="text-ink-3">{coin} {tf} 还没有回测。</span>}
        {runs && runs.length > 0 && (
          <select value={id ?? ""} onChange={(e) => setId(e.target.value)} className="rounded border border-line bg-panel px-2 py-1 text-ink-2" aria-label="选择回测">
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id} · {new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}
              </option>
            ))}
          </select>
        )}
        <button onClick={start} disabled={running} className="rounded-full border border-line px-3 py-1 text-ink-2 hover:bg-panel-2 disabled:opacity-50">
          {running ? "回测进行中…" : "重新回测（管理员）"}
        </button>
        {id && (
          <>
            <a className="text-accent hover:underline" href={`/api/indicators/backtests/${id}/trades?format=csv`}>逐笔交易 CSV</a>
            <a className="text-accent hover:underline" href={`/api/indicators/backtests/${id}`} target="_blank" rel="noreferrer">完整报告 JSON（含逐个预警、箱体）</a>
          </>
        )}
        {msg && <span className="w-full text-ink-3">{msg}</span>}
      </div>

      {id && !rep && <div className="card h-64 animate-pulse" />}
      {rep && (
        <>
          <div className="card grid gap-x-6 gap-y-1 p-4 text-[12px] text-ink-2 sm:grid-cols-2">
            <div>实验 ID <code>{rep.experiment.id}</code> · 代码 {rep.experiment.commit} · 参数 {rep.experiment.configHash} · 数据 {rep.experiment.dataHash}</div>
            <div>
              {bj(rep.from, true)} – {bj(rep.to, true)}，{rep.bars} 根；验证段起 {bj(rep.cuts.valid, true)}，测试段起 {bj(rep.cuts.test, true)}（边界后 {rep.cuts.purgeBars} 根不计）
            </div>
            <div>
              箱体 {rep.boxes.all} 个，已结束 {rep.boxes.closed}（上破 {rep.boxes.up} / 下破 {rep.boxes.down}），删失 {rep.boxes.censored}
            </div>
            <div>
              成本：手续费 {rep.cost.feePct}% + 滑点 {rep.cost.slipPct}% 单边；资金费从 {rep.cost.fundingFrom ? bj(rep.cost.fundingFrom, true) : "—"} 起有，之前的交易标“未含资金费”
            </div>
            <div>
              多数方向基准（只用训练段定：上破占 {v(rep.majority.trainUpShare, "%")}）：{(["all", "train", "valid", "test"] as Split[]).map((s) => `${SPLIT_NAME[s]} ${v(rep.majority.hit[s], "%")}`).join("；")}
            </div>
            <div>LuxAlgo 原版独立箱体 {rep.lux.boxes} 个：最终云颜色 {v(rep.lux.finalColour, "%")}（含突破根，事后复现）；破前一根 {v(rep.lux.prior, "%")}（诊断）</div>
          </div>

          <div className="flex flex-wrap gap-1 text-[12px]">
            {(Object.keys(SPLIT_NAME) as Split[]).map((s) => (
              <button key={s} onClick={() => setSplit(s)} aria-pressed={split === s} className={`rounded-full border px-2.5 py-0.5 ${split === s ? "border-ink text-ink" : "border-line text-ink-3"}`}>
                {SPLIT_NAME[s]}
              </button>
            ))}
          </div>

          <section className="card overflow-x-auto p-4">
            <h3 className="mb-2 text-[14px] font-semibold">首次冻结预警（{SPLIT_NAME[split]}）</h3>
            <table className="w-full min-w-[760px] text-[12px]">
              <thead className="text-left text-ink-3">
                <tr className="border-b border-line">
                  {["预警", "发出", "同向", "反向", "超时", "删失", "取消观察", "限时准确 [95%]", "方向条件命中", "覆盖（有预警的箱）", "提前（中位根数）", "多 / 空"].map((h) => (
                    <th key={h} className="py-1 pr-2 font-normal">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(["J0", "J0t", "LUX"] as const).map((m) => {
                  const w = rep.warnings[split][m];
                  return (
                    <tr key={m} className="border-b border-line/50">
                      <td className="py-1 pr-2">{m === "J0" ? "J0 足迹" : m === "J0t" ? "J0t 主动买入量" : "LuxAlgo 首次 80 分"}{w.exploratory ? <span className="ml-1 text-ink-3">（探索性）</span> : null}</td>
                      <td className="num">{w.issued}</td>
                      <td className="num">{w.hit}</td>
                      <td className="num">{w.wrong}</td>
                      <td className="num">{w.timeout}</td>
                      <td className="num">{w.censored}</td>
                      <td className="num">{w.cancelled}</td>
                      <td className="num">{v(w.timedAccuracy, "%")} <span className="text-ink-3">{ciText(w.timedCi)}</span></td>
                      <td className="num">{v(w.conditional, "%")}</td>
                      <td className="num">{v(w.coverage, "%")}</td>
                      <td className="num">{v(w.leadMedian)}</td>
                      <td className="num">{w.up.n} / {w.down.n}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>

          <section className="card overflow-x-auto p-4">
            <h3 className="mb-2 text-[14px] font-semibold">可执行回测（1 倍，对同方向同持有根数的随机入场）</h3>
            <table className="w-full min-w-[900px] text-[12px]">
              <thead className="text-left text-ink-3">
                <tr className="border-b border-line">
                  {["做法", "笔数", "胜率", "平均 R", "随机 R", "差", "t", "月块 bootstrap", "前半 / 后半", "测试段", "最大回撤", "PF", "缺资金费", "结论"].map((h) => (
                    <th key={h} className="py-1 pr-2 font-normal">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[
                  ...(["J0", "J0t", "LUX"] as const).map((m) => ({ name: `${m} 预警`, t: rep.trades[m] })),
                  ...["A", "B", "C", "D", "M2t", "M2", "M8"].filter((m) => rep.modelTrades[m]).map((m) => ({ name: `${m} 成箱时方向（最长 20 根）`, t: rep.modelTrades[m] })),
                ].map(({ name, t }) => {
                  const s = t.all;
                  return (
                    <tr key={name} className="border-b border-line/50">
                      <td className="py-1 pr-2">{name}</td>
                      <td className="num">{s.n}</td>
                      <td className="num">{v(s.winRate, "%")}</td>
                      <td className="num">{v(s.meanR)}</td>
                      <td className="num">{v(s.controlR)}</td>
                      <td className="num font-medium">{v(s.edgeR)}</td>
                      <td className="num">{v(s.t)}</td>
                      <td className="num text-ink-3">{ciText(s.bootCi)}</td>
                      <td className="num">{v(t.firstHalf.edgeR)} / {v(t.secondHalf.edgeR)}</td>
                      <td className="num">{v(t.test.edgeR)}（{t.test.n}）</td>
                      <td className="num">{v(s.maxDrawdownPct, "%")}</td>
                      <td className="num">{v(s.profitFactor)}</td>
                      <td className="num">{s.fundingMissing ?? "—"}</td>
                      <td className="text-ink-3">{verdict(s, t.firstHalf, t.secondHalf, t.test)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-[11px] text-ink-3">“单币达线”还不是“有优势”：项目标准还要 BTC、ETH 方向一致，并且整页做多重比较校正。</p>
          </section>

          <section className="card overflow-x-auto p-4">
            <h3 className="mb-2 text-[14px] font-semibold">方向任务：同一批箱体，模型对最终突破方向（{SPLIT_NAME[split]}）</h3>
            <table className="w-full min-w-[820px] text-[12px]">
              <thead className="text-left text-ink-3">
                <tr className="border-b border-line">
                  <th className="py-1 pr-2 font-normal">模型</th>
                  <th className="font-normal">成箱时 命中（给出方向的）</th>
                  <th className="font-normal">覆盖 / 中性 / 缺数</th>
                  <th className="font-normal">对 A 配对差</th>
                  <th className="font-normal">成箱后第 3 根</th>
                  <th className="font-normal">破前一根（诊断）</th>
                </tr>
              </thead>
              <tbody>
                {MODELS.map((m) => {
                  const d = rep.direction[split][m];
                  if (!d) return null;
                  const c = (x: DirCell) => (x.predicted ? `${x.rate}%（${x.correct}/${x.predicted}）` : "—");
                  return (
                    <tr key={m} className="border-b border-line/50">
                      <td className="py-1 pr-2">{m}</td>
                      <td className="num">{c(d.initial)} <span className="text-ink-3">{ciText(d.initial.ci)}</span></td>
                      <td className="num">{v(d.initial.coverage, "%")} / {d.initial.abstain} / {d.initial.missing}</td>
                      <td className="num">{d.initial.pairedN ? `${d.initial.pairedDiff} 个百分点（${d.initial.pairedN}）` : "—"}</td>
                      <td className="num">{c(d.fixed)}</td>
                      <td className="num text-ink-3">{c(d.prior)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="mt-2 text-[11px] text-ink-3">命中率只是方向，不是收益；要和上面的多数方向基准比，能不能赚钱看可执行回测那张表。</p>
          </section>
        </>
      )}
    </div>
  );
}
