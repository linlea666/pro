"use client";

import type { RangeStateView } from "@/lib/range/view";
import type { RangeSnap, WarnView } from "@/lib/range/engine";
import { bj, DirTag, pct, pctPlain, px, RESEARCH_NOTE, Row, score, type Mode } from "./range-ui";

const TF_NAME: Record<string, string> = { "1h": "1 小时", "4h": "4 小时", "1d": "日线" };
const FOLLOW_NAME: Record<number, string> = { 1: "突破后观察中", 2: "回踩候选已出现", 3: "收盘回到箱体 · 失效", 4: "观察期结束（不保证延续）", 5: "反向越过旧箱体 · 失效" };

/** 用哪个预警状态机：有完整足迹用 J0，否则用主动买入量版 J0t（标明） */
export function mainWarn(s: RangeSnap): { w: WarnView; model: "J0" | "J0t"; name: string } {
  return s.j0.data ? { w: s.j0, model: "J0", name: "足迹版 J0（区内净量 + 近 5 根净量）" } : { w: s.j0t, model: "J0t", name: "主动买入量版 J0t（整段 tbv 净量 + 近 5 根，没有价格分档）" };
}

function headline(st: RangeStateView): string {
  const s = st.confirmed;
  if (!s) return "后台还没有算出这个周期的结果。";
  const tf = TF_NAME[st.scope.interval];
  if (!s.active) {
    if (s.ev === 2 || s.ev === -2) return `${tf}刚收盘${s.ev === 2 ? "上破" : "下破"}箱体（旧${s.ev === 2 ? "上沿" : "下沿"} ${px(s.ev === 2 ? s.hi : s.lo)}）。突破不保证延续，收盘回到箱体内就算失效。`;
    if (s.follow && (s.follow.state === 1 || s.follow.state === 2)) {
      const lvl = s.follow.side === 1 ? s.follow.high : s.follow.low;
      return `已${s.follow.side === 1 ? "上破" : "下破"}旧箱体，${FOLLOW_NAME[s.follow.state]}：回踩观察旧${s.follow.side === 1 ? "上沿" : "下沿"} ${px(lvl)}，收盘回到 ${px(s.follow.low)}–${px(s.follow.high)} 之内就失效。不保证趋势延续。`;
    }
    return `扫描中：${tf}现在没有确认的箱体（过去 ${st.rules.n} 根的高低差还大于 ${st.rules.sens} 倍 ATR）。图上虚线是已确认的参考高低点，不是箱体。`;
  }
  const { w, model } = mainWarn(s);
  const edge = `上沿 ${px(s.hi)} / 下沿 ${px(s.lo)}`;
  if (!w.data) return `价格在箱体${s.zone}（${edge}）。${model === "J0t" ? "主动买入量" : "足迹"}数据不全，暂时没有方向结论；K 线基线照常。`;
  if (w.outcome === 1) {
    const dir = w.frozen === 1 ? "上破" : "下破";
    const at = w.frozen === 1 ? `收盘高于 ${px(s.hi)}` : `收盘低于 ${px(s.lo)}`;
    return `${bj(w.at)} 收盘首次出现${dir}预警（${Math.round(w.frozenScore ?? 0)} 分），还剩 ${w.left} 根有效。等${at}才算突破，注意反向风险${w.invalid ? "（之后条件已变，观察取消，原预测照样结算）" : ""}。`;
  }
  if (w.stage === "流向分歧") return `价格在箱体${s.zone}，区内和近期的主动成交方向相反，暂无明确方向。观察${edge}。`;
  if (w.stage === "风险过滤" && (w.raw === 1 || w.raw === -1)) return `价格在箱体${s.zone}，主动成交${w.raw === 1 ? "偏买" : "偏卖"}，但${w.risk}，暂不发新预警。观察${edge}。`;
  if (w.stage === "风险过滤") return `价格在箱体${s.zone}，成交力量接近均衡，暂无明确方向；这根${w.risk}，即使有方向也会暂缓预警。观察${edge}。`;
  if (w.stage === "突破观察" || w.stage === "方向酝酿") return `价格在箱体${s.zone}，主动成交${w.raw === 1 ? "偏买" : "偏卖"}（${w.stage}），蓄势 ${Math.round(w.score ?? 0)} 分，还没到 ${st.rules.jointCut} 分的预警线。观察${edge}。`;
  return `价格在箱体${s.zone}，成交力量接近均衡，暂无明确方向。观察${edge}；不构成开仓信号。`;
}

export function ReadCard({ state, mode }: { state: RangeStateView; mode: Mode }) {
  const s = state.confirmed;
  const live = state.live;
  const f = live.forming;
  const crossing = s?.active && f ? (f.c > s.hi! ? `盘中越过上沿 ${px(s.hi)}，等收盘确认` : f.c < s.lo! ? `盘中跌破下沿 ${px(s.lo)}，等收盘确认` : null) : null;
  const mw = s ? mainWarn(s) : null;
  return (
    <div className="card space-y-3 p-4">
      <div>
        <div className="text-[12px] text-ink-3">中文读盘（{TF_NAME[state.scope.interval]} · 已收盘）</div>
        <p className="mt-1 text-[15px] leading-relaxed text-ink">{headline(state)}</p>
        {crossing && <p className="mt-1 rounded bg-warn-soft px-2 py-1 text-[12px] text-ink">{crossing}</p>}
      </div>
      <div>
        <Row k="现价 / 最近收盘">
          {px(live.price)} <span className="text-ink-3">/</span> {px(state.lastConfirmedClose)}
          {live.status !== "valid" && <span className="ml-1 text-[11px] text-ink-3">（现价{live.status === "missing" ? "取不到" : "可能过期"}）</span>}
        </Row>
        {s?.active ? (
          <>
            <Row k="位置">
              {s.zone} · {pctPlain(s.locationPct)}
            </Row>
            <Row k="上沿 / 下沿">
              <span className="text-up">{px(s.hi)}</span> / <span className="text-down">{px(s.lo)}</span>
            </Row>
            <Row k="中轴 / 足迹 POC">
              {px(s.mid)} / {s.poc != null ? px(s.poc) : <span className="text-ink-3">缺数</span>}
            </Row>
            <Row k="箱龄 / 振幅">
              {s.age} 根 / {pctPlain(s.widthPct, 2)}
            </Row>
            <Row k="方向倾向（研究）" hint={mw?.name}>
              <DirTag dir={mw!.w.raw} /> <span className="text-[11px] text-ink-3">{mw!.model}</span>
            </Row>
            <Row k="V3.3 蓄势" hint="0.4 × 近 5 根净量强度 + 0.3 × 一致性 + 0.3 × 波动压缩；不是概率">
              {score(mw!.w.score)}
            </Row>
            <Row k="震荡质量" hint="0.6 × (1 − ER) + 0.4 × 压缩；不是概率">
              {score(s.quality)}
            </Row>
            <Row k="冻结预警">
              {mw!.w.frozen === 0 ? (
                "无"
              ) : (
                <>
                  <DirTag dir={mw!.w.frozen} /> {bj(mw!.w.at)} · {mw!.w.outcome === 1 ? `剩 ${mw!.w.left} 根` : mw!.w.outcome === 2 ? "限时同向" : mw!.w.outcome === 3 ? "限时反向" : "超时没突破"}
                </>
              )}
            </Row>
            <Row k="收盘确认">
              &gt; {px(s.hi)} 上破 / &lt; {px(s.lo)} 下破
            </Row>
            <Row k="风险观察">{mw!.w.risk}</Row>
            <Row k="结构风险参考" hint="另一端外 1 倍 ATR；只是参考距离，不是止损、强平或开仓指令">
              多 {px(s.riskLong)} / 空 {px(s.riskShort)}
            </Row>
            <Row k="数据覆盖">
              足迹 {s.coverage != null ? pctPlain(s.coverage) : "—"} · tbv {s.tbCoverage != null ? pctPlain(s.tbCoverage) : "—"}
            </Row>
          </>
        ) : (
          s && (
            <>
              <Row k="参考压力 / 支撑">
                {px(s.ref?.res)} / {px(s.ref?.sup)}
              </Row>
              {s.follow && (
                <Row k="突破后">
                  {s.follow.side === 1 ? "上破" : "下破"} · {FOLLOW_NAME[s.follow.state]}
                </Row>
              )}
            </>
          )
        )}
      </div>

      {mode === "pro" && s?.active && <ProDetail s={s} />}

      <div>
        <div className="mb-1 text-[12px] text-ink-3">多周期（各自已收盘）</div>
        <div className="grid grid-cols-3 gap-1.5 text-[12px]">
          {state.mtf.map((m) => (
            <div key={m.tf} className={`rounded border px-2 py-1 ${m.tf === state.scope.interval ? "border-ink" : "border-line"}`}>
              <div className="text-ink-3">{TF_NAME[m.tf]}</div>
              <div className="text-ink">{m.t == null ? "未计算" : m.active ? `箱体 · ${m.zone}` : "无箱体"}</div>
              {m.active && <div className="text-ink-3">{(m.stage === "数据不足" ? m.stageT : m.stage) ?? "—"}</div>}
            </div>
          ))}
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-ink-3">{RESEARCH_NOTE} 不含资金费、强平模型。</p>
    </div>
  );
}

function ProDetail({ s }: { s: RangeSnap }) {
  const models: [string, keyof RangeSnap["models"]][] = [
    ["A·CLV", "A"],
    ["B·实体", "B"],
    ["C·位置", "C"],
    ["D·共识", "D"],
    ["M2·足迹", "M2"],
    ["M3·持续", "M3"],
    ["M4·位置", "M4"],
    ["M4p·POC", "M4p"],
    ["M5·吸收", "M5"],
    ["M7·组合", "M7"],
    ["M8·区内", "M8"],
    ["M9·堆叠", "M9"],
    ["M10·吸收增强", "M10"],
    ["M11·局部", "M11"],
    ["M2t·tbv（新候选）", "M2t"],
  ];
  return (
    <details className="rounded-lg border border-line p-2" open>
      <summary className="cursor-pointer text-[12px] text-ink-2">专业：分项和来源</summary>
      <div className="mt-1">
        <Row k="整段 / 区内 / 区外净量">
          {pct(s.flow)} / {pct(s.insideFlow)} / {pct(s.outsideFlow)}
        </Row>
        <Row k="上沿 / 下沿局部净量">
          {pct(s.topFlow)} / {pct(s.lowFlow)}
        </Row>
        <Row k="近 5 根净量（足迹 / tbv）">
          {pct(s.recentFlow)} / {pct(s.tbRecentFlow)}
        </Row>
        <Row k="整段 tbv 净量">{pct(s.tbFlow)}</Row>
        <Row k="区外量占比">{pctPlain(s.outsideShare)}</Row>
        <Row k="VAL / VAH">
          {px(s.vaLow)} / {px(s.vaHigh)}
        </Row>
        <Row k="ER / 短长 ATR 比">
          {s.er?.toFixed(2) ?? "—"} / {s.comp?.toFixed(2) ?? "—"}
        </Row>
        <Row k="旧 CLV 蓄势 / V3.2 蓄势">
          {score(s.clvScore)} / {score(s.readiness)}
        </Row>
        <Row k="J0 / J0t 阶段">
          {s.j0.stage} / {s.j0t.stage}
        </Row>
        <Row k="边界局部样本 上 / 下">
          {s.upSamples} / {s.lowSamples}
        </Row>
        <Row k="这根堆叠失衡 买 / 卖">{s.barUsable ? `${s.stackBuy} / ${s.stackSell}` : "缺数"}</Row>
        <Row k="这根足迹 / K 线量">{s.volMatch != null ? pctPlain(s.volMatch, 2) : "—"}</Row>
        <Row k="最近 100 根足迹可用">{s.valid100} 根</Row>
        <Row k="量守恒残差">{s.conservation != null ? s.conservation.toExponential(1) : "—"}</Row>
        <Row k="同箱修正原版">
          <DirTag dir={s.sameLxDir} /> {score(s.sameLxScore)}
        </Row>
        <Row k="LuxAlgo 原版独立箱体">{s.lux.active ? `${px(s.lux.lo)}–${px(s.lux.hi)} · ${score(s.lux.score)}` : "无"}</Row>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px] sm:grid-cols-3">
        {models.map(([name, k]) => (
          <div key={k} className="flex items-center justify-between gap-1">
            <span className="truncate text-ink-3">{name}</span>
            <DirTag dir={s.models[k]} />
          </div>
        ))}
      </div>
      <p className="mt-1 text-[11px] text-ink-3">14 个研究模型只对照、不投票；“缺数”表示数据不够，“中性”表示有数据但没过阈值。</p>
    </details>
  );
}
