"use client";
import { useCallback, useEffect, useState } from "react";
import type { Dashboard, Pending, SeriesPoint } from "@/lib/pmi/page";
import type { Account } from "@/lib/pmi/types";
import { DISPLAY, LABELS, PLAIN, QUADRANT_LABELS, RULES } from "@/lib/pmi/rules";
import { rankWindow } from "@/lib/pmi/display";
import { marginCost } from "@/lib/pmi/math";
import { LinkedChart } from "./LinkedChart";
import { SixQuestions, StructureCompare, Dimensions, Timeline } from "./PmiBrief";
const num = (n: number | null | undefined, d = 2) =>
  n == null || !Number.isFinite(n)
    ? "暂无"
    : n.toLocaleString("zh-CN", {
        maximumFractionDigits: d,
        minimumFractionDigits: d,
      });
const pct = (n: number | null | undefined, d = 1) =>
  n == null ? "暂无" : num(n * 100, d) + "%";
/** Beijing wall clock is primary; UTC is kept in brackets so logs and archives stay comparable. */
const bj = (t: number) =>
  new Date((t + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 16);
const utc = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);
const time = (t: number | null | undefined) =>
  t == null ? "未知" : `${bj(t)} 北京（${utc(t)} UTC）`;
const tiny = (v: number | null | undefined, threshold: number) =>
  v != null && Number.isFinite(v) && Math.abs(v) < threshold;
const box = "rounded-2xl border border-line bg-panel p-4 sm:p-5";
const ENGINE_FROM = {
  table: "已存储状态表",
  lagging: "状态表最近一个已算出的时点（后台还没算到这个时点）",
  replay: "后台为这个历史时点单独计算的结果",
} as const;
const SIDE_TEXT = {
  support: "支持",
  against: "反对",
  unknown: "未知",
  notApplicable: "不适用",
} as const;
function Term({ k, pro }: { k: keyof typeof PLAIN; pro: boolean }) {
  const p = PLAIN[k];
  return (
    <p className="mt-1 text-xs leading-5 text-ink-3">
      <span className="font-medium text-ink-2">{p.term}：</span>
      {p.plain}
      {pro && <span className="block">公式：{p.formula}</span>}
    </p>
  );
}
function RatioBar({
  value,
  left = "多头",
  right = "空头",
}: {
  value: number | null;
  left?: string;
  right?: string;
}) {
  return value == null ? (
    <p className="py-3 text-ink-3">暂无有效观测</p>
  ) : (
    <div className="space-y-2">
      <div className="flex justify-between gap-2 text-sm">
        <span>
          {left} {pct(value)}
        </span>
        <span>
          {right} {pct(1 - value)}
        </span>
      </div>
      <div
        className="flex h-2.5 overflow-hidden rounded-full bg-panel-2"
        role="img"
        aria-label={`${left}${pct(value)}，${right}${pct(1 - value)}`}
      >
        <div style={{ width: `${value * 100}%` }} className="bg-accent" />
        <div className="flex-1 bg-ink-3 opacity-50" />
      </div>
    </div>
  );
}
function AccountCard({
  title,
  value,
  position = false,
  top = false,
  term,
  pro,
}: {
  title: string;
  value: Account;
  position?: boolean;
  top?: boolean;
  term: keyof typeof PLAIN;
  pro: boolean;
}) {
  return (
    <article className={box}>
      <h3 className="mb-4 font-medium">{title}</h3>
      <RatioBar value={value.share?.long ?? null} />
      <p className="mt-4 text-sm">
        {value.share
          ? position
            ? `持仓规模中约 ${num(value.share.long * 100, 0)}% 为多头。`
            : `每100个净持仓账户中约 ${num(value.share.long * 100, 0)} 个净多、${num(value.share.short * 100, 0)} 个净空。`
          : "数据缺失或过期，不能判断账户偏向。"}
      </p>
      {value.share?.ratio != null && (
        <p className="mt-1 text-xs text-ink-3">原始多空比 {num(value.share.ratio, 3)}（多 ÷ 空）</p>
      )}
      <p className="mt-2 text-sm text-ink-2">
        24h {num(value.change24)} 个百分点 · 7天 {num(value.change168)} 个百分点
        {tiny(value.change24, DISPLAY.tinyShareChangePP) &&
          " · 24 小时变化不到 1 个百分点，幅度很小"}
      </p>
      <p className="mt-2 text-sm text-ink-2">
        {value.rank.value == null
          ? "历史不足，暂不判断是否极端"
          : `和${rankWindow(value.rank, RULES.rankDays)}比排第 ${num(value.rank.value * 100, 1)} 百分位；这段时间的中位数 ${pct(value.rank.median)}`}
      </p>
      <Term k="rank" pro={pro} />
      <p className="mt-3 text-xs leading-5 text-ink-3">
        {position
          ? "这是仓位规模，不是账户人数。"
          : "这是账户数量，不是资金金额，不能直接视为散户。"}
        {top && (
          <>
            <br />
            名单随保证金余额（含浮动盈亏）变化，不是固定一批账户。
          </>
        )}
        <br />
        Binance USDⓈ-M · {time(value.at)}
      </p>
      <details open={pro || undefined} className="mt-3 text-sm text-ink-2">
        <summary className="cursor-pointer py-1">公式与历史依据</summary>
        <p>
          原始多空比{" "}
          {value.share?.ratio == null
            ? "未定义 / 缺失"
            : num(value.share.ratio, 4)}
          ；份额 = R / (1 + R)。有有效原始份额时优先使用。
        </p>
        <p>
          分位只对严格过去样本做中位秩；{value.rank.n} 个有效小时，跨度{" "}
          {num(value.rank.spanHours / 24, 0)} 天，覆盖{" "}
          {pct(value.rank.coverage)}。分位不是涨跌概率。
        </p>
        <p>大户按交易所保证金余额前20%定义，不等于聪明钱。</p>
      </details>
    </article>
  );
}
interface StudyRow {
  family: string;
  id: string;
  description?: string;
  direction?: number;
  horizon: number;
  split: string;
  stats: {
    n: number;
    netN: number;
    mean: number | null;
    ci95: number[] | null;
    maeMean: number | null;
    mfeMean: number | null;
    grossMean?: number | null;
    fundingMean?: number | null;
  };
  q: number | null;
  qPrimary?: number | null;
  verdict: string;
  controls: Record<
    string,
    { n: number; edge: number | null; ci95: number[] | null }
  >;
}
interface BaseRate {
  hours: number;
  share: number;
  runs: number;
  independentEvents24h: number;
  medianRunHours: number | null;
}
interface Study {
  verdict: string;
  rows: StudyRow[];
  blockers: string[];
  version: string;
  dataVersion?: string;
  coverageEnd?: string;
  baseRates?: {
    full?: Record<string, BaseRate>;
    last12Months?: Record<string, BaseRate>;
  };
  acceptance?: { retrospectivePassed?: number; forwardPassed?: number };
  primaryHypotheses?: {
    horizon: number;
    variants: string[];
    declaredAfter?: string;
  };
  bhFamily?: { all?: string; primary?: string; gate?: string };
}
const CASE_DAYS = [
  ["2026-08-19", "2026-08-19T20:15"],
  ["2026-09-23", "2026-09-23T20:15"],
  ["2026-11-01", "2026-11-01T20:15"],
  ["2026-12-02", "2026-12-02T20:15"],
] as const;
export function PerpView() {
  const [data, setData] = useState<Dashboard | null>(null),
    [points, setPoints] = useState<SeriesPoint[]>([]),
    [study, setStudy] = useState<Study | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [pro, setPro] = useState(false),
    [asOf, setAsOf] = useState<number | null>(null),
    [date, setDate] = useState<string>(CASE_DAYS[0][1]),
    [days, setDays] = useState(7),
    [outcome, setOutcome] = useState(false),
    [waiting, setWaiting] = useState<Pending | null>(null);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError("");
      const q = `coin=BTC&tf=1h&days=${days}${asOf == null ? "" : `&asOf=${asOf}&outcome=${outcome ? 1 : 0}`}`;
      try {
        const res = await Promise.all([
          fetch("/api/perp/dashboard?" + q, { signal }),
          fetch("/api/perp/series?" + q, { signal }),
          fetch(`/api/perp/research?coin=BTC${asOf != null && !outcome ? `&asOf=${asOf}` : ""}`, { signal }),
        ]);
        if (res.some((r) => !r.ok))
          throw new Error("请求失败或请求过于频繁，请稍后重试。");
        const [d, s, r] = await Promise.all(res.map((x) => x.json()));
        // nothing stored for this point yet: the server queued it instead of computing in the request
        const wait = [d, s].find((x) => x.status === "computing") as Pending | undefined;
        setWaiting(wait ?? null);
        setStudy(r);
        if (wait) return;
        setData(d);
        setPoints(s.points);
      } catch (e) {
        if ((e as Error).name !== "AbortError")
          setError(
            e instanceof TypeError
              ? "网络连接失败，请稍后重试。"
              : "数据读取失败或请求过于频繁，请稍后重试。",
          );
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [asOf, days, outcome],
  );
  useEffect(() => {
    if (!waiting || waiting.replay === "disabled") return;
    const id = setTimeout(() => void refresh(), waiting.retryAfterSec * 1000);
    return () => clearTimeout(id);
  }, [waiting, refresh]);
  useEffect(() => {
    setData(null);
    setPoints([]);
    setWaiting(null);
    const c = new AbortController();
    void refresh(c.signal);
    const id =
      asOf == null ? setInterval(() => void refresh(c.signal), 60000) : null;
    return () => {
      c.abort();
      if (id) clearInterval(id);
    };
  }, [refresh, asOf]);
  const f = data?.features,
    s = data?.state;
  const oiLabel = {
    build: "未平仓数量在积累",
    reduce: "未平仓数量在退出",
    flushCandidate: "未平仓数量明显减少候选",
    normal: "未形成极端变化",
    unknown: "OI 证据不足",
  };
  const response = {
    buyAbsorbed: "疑似买盘被卖方吸收",
    sellAbsorbed: "疑似卖盘被买方吸收",
    normal: "未形成强响应背离",
    unknown: "价格响应证据不足",
  };
  const stateRows = (study?.rows ?? [])
    .filter(
      (r) =>
        r.split === "retrospective" &&
        ((s?.tags as string[] | undefined)?.includes(r.id) ?? false),
    )
    .sort((a, b) => a.horizon - b.horizon)
    .slice(0, 8);
  const primaryRows = (study?.rows ?? [])
    .filter((r) => r.split === "retrospective" && r.qPrimary != null)
    .slice(0, 12);
  const baseFull = s ? study?.baseRates?.full?.[s.primary] : undefined,
    baseYear = s ? study?.baseRates?.last12Months?.[s.primary] : undefined;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium tracking-widest text-accent">
            BTC · PERPETUAL MARKET INTELLIGENCE
          </p>
          {data?.simulation && (
            <p className="text-warn">
              模拟数据 · 仅供界面验收，不是真实市场观测
            </p>
          )}
          <h1 className="mt-2 text-2xl font-semibold sm:text-3xl">合约博弈</h1>
          <p className="mt-2 text-sm text-ink-2">
            看懂账户偏向、仓位变化与真实成交响应
          </p>
        </div>
        <button
          type="button"
          aria-pressed={pro}
          onClick={() => setPro(!pro)}
          className="rounded-lg border border-line bg-panel px-4 py-2 text-sm"
        >
          {pro ? "切换新手模式" : "展开专业模式"}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
        <span className="rounded-full bg-panel-2 px-3 py-1.5">
          BTCUSDT · Binance 永续
        </span>
        <span className="rounded-full bg-panel-2 px-3 py-1.5">
          1小时已确认状态
        </span>
        <span className="rounded-full bg-warn-soft px-3 py-1.5 text-warn">
          描述性指标 · 预测优势待验证
        </span>
        <span className="rounded-full bg-panel-2 px-3 py-1.5">
          时间均为北京时间（括号内 UTC）
        </span>
        {asOf != null && (
          <span className="rounded-full bg-accent-soft px-3 py-1.5 text-accent">
            历史回放 · 默认不显示未来
          </span>
        )}
      </div>
      {error && (
        <div role="alert" className={box}>
          <p>{error}</p>
          <button
            onClick={() => void refresh()}
            className="mt-3 rounded-lg border border-line px-4 py-2"
          >
            重试
          </button>
        </div>
      )}
      {waiting && !data && (
        <p role="status" className={box}>
          {waiting.reason}
        </p>
      )}
      {loading && !data && !waiting && (
        <p role="status" className={box}>
          正在读取 BTC 独立历史数据并核查证据…
        </p>
      )}
      {f && s && data && (
        <>
          {data.brief && <SixQuestions brief={data.brief} />}
          <section className={box}>
            <div className="flex flex-wrap justify-between gap-4">
              <div>
                <p className="text-sm text-ink-3">当前合约市场</p>
                <h2 className="mt-2 text-2xl font-semibold">
                  {LABELS[s.primary]}
                </h2>
                <p className="mt-3 max-w-3xl leading-7 text-ink-2">
                  {s.primary === "unknown"
                    ? "关键历史或最新观测不足，以下原始数字可供理解，不足以形成完整市场判断。"
                    : "这是多项独立条件组成的市场结构描述，不能据此确认下一步一定上涨或下跌。"}
                </p>
                {baseFull && (
                  <p className="mt-2 text-sm text-ink-2">
                    这个状态在全部历史里占 {pct(baseFull.share)}（{baseFull.hours}{" "}
                    个小时），独立事件 {baseFull.independentEvents24h} 次，中位持续{" "}
                    {baseFull.medianRunHours == null
                      ? "未知"
                      : num(baseFull.medianRunHours, 0) + " 小时"}
                    {baseYear ? `；最近 12 个月占 ${pct(baseYear.share)}` : ""}。
                  </p>
                )}
              </div>
              <div className="min-w-0">
                <p className="text-xs text-ink-3">
                  最后已确认收盘 · 非即时价格
                </p>
                <p className="mt-1 text-2xl tabular-nums">
                  {num(f.price)} <span className="text-sm">USDT</span>
                </p>
                <p className="mt-3 text-xs text-ink-3">
                  即时价格 · 单独一路，不进入状态计算
                </p>
                {data.realtime.price == null ? (
                  <p className="mt-1 text-sm text-ink-2">
                    {data.realtime.reason ?? "即时价格暂不可用"}
                  </p>
                ) : (
                  <>
                    <p className="mt-1 text-xl tabular-nums">
                      {num(data.realtime.price)}{" "}
                      <span className="text-sm">USDT</span>
                      {data.realtime.change24 != null && (
                        <span className="ml-2 text-sm">
                          24h {data.realtime.change24 >= 0 ? "+" : ""}
                          {num(data.realtime.change24, 2)}%
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-ink-3">
                      {time(data.realtime.at)}
                    </p>
                  </>
                )}
              </div>
            </div>
            <p className="mt-3 text-sm text-ink-2">
              独立价格背景：
              {data.priceContexts
                .map(
                  (c) =>
                    `${c.periodHours === 4 ? "4小时" : "日线"} ${c.background === "up" ? "上行" : c.background === "down" ? "下行" : c.background === "range" ? "横盘" : c.background === "unknown" ? "证据不足" : "混合/修复"}`,
                )
                .join(" · ")}
            </p>
            {f.quadrant && (
              <p className="mt-2 text-sm text-ink-2">
                价格与未平仓的组合：{QUADRANT_LABELS[f.quadrant]}
              </p>
            )}
            <dl className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                [
                  "账户相对集中",
                  s.accountCrowding === "long"
                    ? "多头处于历史高分位"
                    : s.accountCrowding === "short"
                      ? "空头处于历史高分位"
                      : s.accountCrowding === "unknown"
                        ? "历史不足"
                        : "未到历史极端",
                ],
                ["未平仓规模", oiLabel[s.oiCycle as keyof typeof oiLabel]],
                [
                  "价格响应",
                  response[s.priceResponse as keyof typeof response],
                ],
                [
                  "反转候选",
                  s.tags.includes("S11")
                    ? "下方反转候选"
                    : s.tags.includes("S12")
                      ? "上方反转候选"
                      : "暂未形成",
                ],
              ].map(([k, v]) => (
                <div key={k} className="rounded-xl bg-panel-2 p-3">
                  <dt className="text-xs text-ink-3">{k}</dt>
                  <dd className="mt-2 text-sm">{v}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 text-xs text-ink-3">
              确认收盘 {time(data.confirmedAt)} · 计算时点 {time(data.asOf)} ·{" "}
              {data.status === "ok"
                ? "核心数据可用"
                : data.status === "partial"
                  ? "部分数据缺失"
                  : "当前数据不可用"}
            </p>
            {s.tags.length > 0 && (
              <p className="mt-3 text-sm">
                同时满足：{s.tags.map((t) => LABELS[t]).join("；")}
              </p>
            )}
            {s.conflicts.map((c) => (
              <p key={c} className="mt-2 text-sm text-warn">
                分歧：{c}
              </p>
            ))}
            <details className="mt-4 text-sm">
              <summary className="cursor-pointer py-2">
                证据、缺项与何时失效
              </summary>
              <ul className="list-inside list-disc space-y-2 text-ink-2">
                {data.evidence.map((e) => (
                  <li key={e.ruleId}>
                    {e.feature}: {num(e.value, 4)} {e.unit} — {e.explanation}
                  </li>
                ))}
                {f.missing.map((m) => (
                  <li key={m.feature} className="text-warn">
                    缺项 {m.feature}：{m.reason}
                  </li>
                ))}
                {s.invalidation.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
              <p className="mt-3">下一步：{s.nextObservations.join(" ")}</p>
            </details>
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">谁在做多，谁在做空</h2>
            <div className="grid gap-4 lg:grid-cols-3">
              <AccountCard
                title="全账户偏向"
                value={f.accounts.all}
                term="share"
                pro={pro}
              />
              <AccountCard
                title="大户账户偏向"
                value={f.accounts.topAccount}
                top
                term="topAccount"
                pro={pro}
              />
              <AccountCard
                title="大户持仓规模"
                value={f.accounts.topPosition}
                position
                top
                term="topPosition"
                pro={pro}
              />
            </div>
            <p className="mt-3 text-sm leading-6 text-ink-2">
              全账户多头与大户持仓多头相差 {num(f.divergence.pp)}{" "}
              个百分点；不能反推出小账户资金。当前同向历史拥挤连续{" "}
              {f.crowdHours} 个有效小时，缺口即中断。
              {pro &&
                `D1=${num(f.divergence.d1, 4)}，D2=${num(f.divergence.d2, 4)}，D=${num(f.divergence.d, 4)}；D为log ratio差。`}
            </p>
            <Term k="divergence" pro={pro} />
          </section>
          {data.brief && (
            <>
              <StructureCompare brief={data.brief} />
              <Dimensions brief={data.brief} pro={pro} />
              <Timeline brief={data.brief} />
            </>
          )}
          {pro && s.candidates && (s.candidates.lower || s.candidates.upper) && (
            <section className={box}>
              <h3 className="font-medium">反转候选（事件）</h3>
              {([s.candidates.lower, s.candidates.upper] as const).map(
                (c) =>
                  c && (
                    <p key={c.id} className="mt-2 text-sm text-ink-2">
                      {c.side === "lower" ? "下方" : "上方"}候选 {c.id}：
                      {{ active: "等待确认", confirmed: "已确认", invalidated: "已失效", expired: "已过期" }[c.status]}
                      ；创建 {time(c.createdAt)}，有效到 {time(c.expiresAt)}，收盘
                      {c.side === "lower" ? "低于" : "高于"} {num(c.level)} 即失效。历史上（2021 年起）下方候选从未出现，上方只出现过 1 小时。
                    </p>
                  ),
              )}
            </section>
          )}
          <section>
            <h2 className="mb-3 text-lg font-semibold">仓位在增加，还是退出</h2>
            <div className="grid gap-4 md:grid-cols-2">
              <article className={box}>
                <h3 className="font-medium">未平仓数量 OI</h3>
                <p className="mt-3 text-2xl">{num(f.oi.value, 0)} BTC</p>
                <p className="mt-2 text-sm">
                  24小时前 {num(f.oi.before24, 0)} BTC → 当前；24h{" "}
                  {pct(f.oi.change24, 2)} · 4h {pct(f.oi.change4, 2)}
                  {tiny(f.oi.change24, DISPLAY.tinyOiChange) &&
                    " · 24 小时变化不到 1%，幅度很小"}
                </p>
                <Term k="oi" pro={pro} />
                <p className="mt-3 text-sm text-ink-2">
                  每份合约都有多空对手方。数量增加无法识别新增多单或空单，也不表示实际杠杆倍数。
                </p>
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer">来源与公式</summary>
                  <p>
                    Binance BTCUSDT · {time(f.oi.at)}；变化 = 当前基础币 OI /
                    过去 OI − 1。过去90天变化分位 {pct(f.oi.rank.value)}（中位数{" "}
                    {pct(f.oi.rank.median, 2)}），{f.oi.rank.n} 个样本。缺锚点返回暂无。
                  </p>
                </details>
              </article>
              <article className={box}>
                <h3 className="font-medium">最近已结算资金费率</h3>
                <p className="mt-3 text-2xl">
                  {pct(f.funding?.rate, 4)}{" "}
                  <span className="text-sm">
                    / {f.funding?.intervalHours ?? "未知"} 小时
                  </span>
                </p>
                <p className="mt-2 text-sm">
                  {f.funding
                    ? f.funding.rate > 0
                      ? "多头付给空头"
                      : f.funding.rate < 0
                        ? "空头付给多头"
                        : "该次费率为零"
                    : "缺少已结算数据"}
                  {tiny(f.funding?.f8, DISPLAY.tinyFundingF8) &&
                    " · 折算 8 小时费率不到 0.002%，幅度很小"}
                </p>
                <Term k="funding" pro={pro} />
                <p className="mt-3 text-sm text-ink-2">
                  1万 U 名义仓位每次约{" "}
                  {num(f.funding ? Math.abs(f.funding.cost) : null)}{" "}
                  U；若费率和周期不变，每天约{" "}
                  {num(
                    f.funding?.daily == null ? null : Math.abs(f.funding.daily),
                  )}{" "}
                  U。不是固定保证金成本，也不是未来实际账单。
                </p>
                {f.funding?.daily != null && (
                  <ul className="mt-2 space-y-1 text-sm text-ink-2">
                    {DISPLAY.leverageExamples.map((lev) => {
                      const share = marginCost(
                        f.funding!.rate,
                        f.funding!.intervalHours,
                        lev,
                        DISPLAY.notional,
                      );
                      return (
                        <li key={lev}>
                          {lev} 倍杠杆：保证金 {num(DISPLAY.notional / lev, 0)} U，
                          每天约 {num(Math.abs(f.funding!.daily!))} U（占保证金{" "}
                          {pct(share == null ? null : Math.abs(share), 3)}）
                        </li>
                      );
                    })}
                  </ul>
                )}
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer">来源与公式</summary>
                  <p>
                    Binance · {time(f.funding?.t)}
                    ；单次名义价值×费率；8h归一为费率×8/实际周期。周期未知不归一。历史分位{" "}
                    {pct(f.funding?.rank.value)}（中位数{" "}
                    {pct(f.funding?.rank.median, 4)}）。正费率可能只是正常基准。
                  </p>
                </details>
              </article>
            </div>
            <p className="mt-3 text-sm text-ink-3">
              强平观测：未知，未接入连续完整采样。OI
              下降只称仓位退出，不称已发生强平。
            </p>
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">现货与合约的主动成交</h2>
            <div className="grid gap-4 md:grid-cols-2">
              {[
                ["合约", f.perpFlow, "binance-futures"],
                ["现货", f.spotFlow, "binance-spot"],
              ].map(([title, fl, source]) => {
                const v = fl as typeof f.perpFlow;
                return (
                  <article key={String(title)} className={box}>
                    <h3 className="mb-4 font-medium">
                      {String(title)} · 过去4小时
                    </h3>
                    <RatioBar
                      value={v?.buyShare ?? null}
                      left="主动买"
                      right="主动卖"
                    />
                    <p className="mt-4">净主动成交 {num(v?.delta)} BTC</p>
                    {tiny(v?.imbalance, DISPLAY.tinyImbalance) && (
                      <p className="mt-1 text-sm text-ink-2">
                        主动买卖差距不到成交量的 2%，幅度很小。
                      </p>
                    )}
                    <Term k="imbalance" pro={pro} />
                    <p className="mt-3 text-sm text-ink-2">
                      买量减卖量，反映主动成交方向；不是人数、净资本流入，也不能识别开仓和平仓。
                    </p>
                    <details className="mt-3 text-sm">
                      <summary className="cursor-pointer">
                        来源、窗口与计算
                      </summary>
                      <p>
                        {String(source)} · 截至 {time(f.confirmedAt)}。delta =
                        2×taker buy − 总量；imbalance = delta / 总量：
                        {pct(v?.imbalance)}
                        。4根小时K线必须完整；无量或缺少主动买量显示暂无。
                      </p>
                    </details>
                  </article>
                );
              })}
            </div>
            <p className="mt-3 text-sm text-ink-2">
              价格响应：{response[s.priceResponse as keyof typeof response]}
              。同期 z4 = {num(f.z4)}，仅为稳健波动归一，不是概率。
            </p>
            <Term k="z" pro={pro} />
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <p className="rounded-xl bg-panel-2 p-4 text-sm">
                Coinbase 修正溢价：{pct(data.background.premium?.value, 3)}
                。公式 cbUSD / (bnUSDT × USDTUSD) −
                1；同小时三报价，缺失不推断机构买卖。
              </p>
              <p className="rounded-xl bg-panel-2 p-4 text-sm">
                ETF 最近已知日资金：
                {data.background.etf
                  ? `${data.background.etf.day}，${num(data.background.etf.flow / 1e8)} 亿美元`
                  : "暂无可靠时点内已知数据"}
                。仅作日频背景，不参与小时状态。
              </p>
            </div>
          </section>
          <section className={box}>
            <h2 className="text-lg font-semibold">反转条件观察</h2>
            <p className="mt-2 text-sm text-ink-2">
              六个方向各看一遍，支持与反对都列出来。这是双向证据，不是完成进度，也不要求全部通过。多头账户超过80%时仍可能反转。
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              {(
                [
                  ["下方观察（反转向上）", data.reversal.long],
                  ["上方观察（反转向下）", data.reversal.short],
                ] as const
              ).map(([title, items]) => (
                <div key={title} className="rounded-xl bg-panel-2 p-4">
                  <h3 className="font-medium">{title}</h3>
                  <ul className="mt-2 space-y-3 text-sm text-ink-2">
                    {items.map((it) => (
                      <li key={it.id}>
                        <span className="font-medium text-ink">
                          {it.label}
                        </span>
                        <span className="ml-2 rounded bg-panel px-2 py-0.5 text-xs">
                          {SIDE_TEXT[it.side]}
                        </span>
                        <span className="block text-xs text-ink-3">
                          {it.plain}
                        </span>
                        <span className="block">{it.detail}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            <p className="mt-3 text-sm text-ink-3">
              局部结构转强/转弱仍不是长期趋势反转。4H/日线背景从各自完整聚合价格独立计算，不用1H状态代替。
            </p>
          </section>
        </>
      )}
      <section className={box}>
        <h2 className="text-lg font-semibold">时光机与共享时间轴</h2>
        <p className="mt-2 text-sm text-ink-2">
          输入北京时间。只显示该时点可用的数据；历史发布时间为估算，候选案例不构成无偏验证。
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const t = Date.parse(date + ":00+08:00") / 1000;
            if (!Number.isFinite(t) || t > Date.now() / 1000) {
              setError("请选择有效的过去北京时间");
              return;
            }
            setAsOf(t);
          }}
          className="mt-4 flex flex-wrap items-end gap-3"
        >
          <label className="min-w-0 text-sm">
            历史时点（北京时间）
            <input
              type="datetime-local"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="mt-1 block max-w-full rounded-lg border border-line bg-bg p-2"
              required
            />
          </label>
          <button className="rounded-lg bg-accent px-4 py-2 text-sm text-white">
            回放
          </button>
          <button
            type="button"
            onClick={() => setAsOf(null)}
            className="rounded-lg border border-line px-4 py-2 text-sm"
          >
            返回最新
          </button>
        </form>
        <div className="mt-4 flex flex-wrap gap-2">
          {CASE_DAYS.map(([day, local]) => (
            <button
              key={day}
              onClick={() => {
                setDate(local);
                setAsOf(Date.parse(local + ":00+08:00") / 1000);
              }}
              className="rounded-lg border border-line px-3 py-2 text-xs"
            >
              {day} 待核实案例
            </button>
          ))}
        </div>
        <div className="my-4 flex flex-wrap gap-2">
          {[1, 7, 30, 90].map((d) => (
            <button
              key={d}
              aria-pressed={days === d}
              onClick={() => setDays(d)}
              className={`rounded-lg border border-line px-3 py-2 text-sm ${days === d ? "bg-accent-soft text-accent" : ""}`}
            >
              {d === 1 ? "24小时" : d + "天"}
            </button>
          ))}
        </div>
        <label className="my-4 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            disabled={asOf == null}
            checked={outcome}
            onChange={(e) => setOutcome(e.target.checked)}
          />
          显式显示事后结果（使用未来数据）
        </label>
        {data?.outcomes && (
          <div className="my-4 rounded-xl bg-panel-2 p-4 text-sm text-ink-3">
            <p>
              事后结果：从决策后第一根小时开盘起算，不能作为当时证据或预测。资金费缺失时净收益未知。
            </p>
            {data.outcomes.map((r) => (
              <p key={r.horizon} className="mt-2">
                {r.horizon}小时：多头毛收益 {pct(r.long?.gross, 2)} / 估算净收益{" "}
                {pct(r.long?.net, 2)}；空头估算净收益 {pct(r.short?.net, 2)}
              </p>
            ))}
          </div>
        )}
        <LinkedChart points={points} />
      </section>
      <section className={box}>
        <h2 className="text-lg font-semibold">历史研究 · 不以案例证明预测力</h2>
        <p className="mt-3 leading-7">{study?.verdict ?? "独立研究报告待生成"}</p>
        <p className="mt-2 text-sm text-ink-2">
          样本收益扣除预注册成本；按不重叠事件统计。通过晋级门槛{" "}
          {study?.acceptance?.retrospectivePassed ?? 0} 个、前瞻验证{" "}
          {study?.acceptance?.forwardPassed ?? 0}{" "}
          个；没有可证明的优势。CI为均值区间，不是单次行情范围。
        </p>
        {study?.dataVersion && (
          <p className="mt-2 text-xs text-ink-3">
            报告 {study.version} · 数据版本 {study.dataVersion.slice(0, 12)}… ·
            覆盖到{" "}
            {study.coverageEnd
              ? study.coverageEnd.replace("T", " ").slice(0, 16) + " UTC"
              : "未知"}
          </p>
        )}
        {stateRows.length === 0 ? (
          <p className="mt-4 text-sm text-ink-2">
            当前状态（{s ? LABELS[s.primary] : "未知"}）在最终回顾期没有对应的状态假设结果，或该时点还没有研究报告；下面只列预注册主假设。
          </p>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {stateRows.map((r) => (
              <article
                key={r.id + "-" + r.horizon}
                className="rounded-xl bg-panel-2 p-4 text-sm"
              >
                <h3>
                  {r.family} · {r.id} · {r.horizon}小时
                  {r.description ? ` · ${r.description}` : ""}
                </h3>
                <p className="mt-1 text-xs text-ink-3">
                  检验方向：{r.direction === -1 ? "之后下跌（做空）" : "之后上涨（做多）"}
                </p>
                <p className="mt-2">
                  事件 {r.stats.n}，净收益可用 {r.stats.netN}；平均净收益{" "}
                  {pct(r.stats.mean, 3)}（毛收益 {pct(r.stats.grossMean, 3)}，资金费{" "}
                  {pct(r.stats.fundingMean, 3)}）
                </p>
                <p>
                  95%区间{" "}
                  {r.stats.ci95
                    ? r.stats.ci95.map((v) => pct(v, 3)).join(" 至 ")
                    : "样本不足"}
                </p>
                <p>
                  匹配对照差 {pct(r.controls.matched?.edge, 3)} · q{" "}
                  {num(r.q, 4)}
                  {r.qPrimary != null && ` · 主假设族 q ${num(r.qPrimary, 4)}`}
                </p>
                <p>
                  MAE {pct(r.stats.maeMean)} · MFE {pct(r.stats.mfeMean)}
                </p>
                <p className="mt-2 text-warn">{r.verdict}</p>
              </article>
            ))}
          </div>
        )}
        <details open={pro || undefined} className="mt-4 text-sm">
          <summary className="cursor-pointer py-2">
            预注册主假设族（{study?.primaryHypotheses?.variants.length ?? 0} 条，
            {study?.primaryHypotheses?.horizon ?? 24}小时）
          </summary>
          <p className="text-ink-2">
            {study?.primaryHypotheses?.declaredAfter ?? ""}
          </p>
          <p className="mt-1 text-ink-2">
            {study?.bhFamily?.gate ?? ""}
          </p>
          <ul className="mt-2 space-y-2 text-ink-2">
            {primaryRows.map((r) => (
              <li key={r.id}>
                {r.family} · {r.id}：事件 {r.stats.n}，平均净收益{" "}
                {pct(r.stats.mean, 3)}，主假设族 q {num(r.qPrimary, 4)} —{" "}
                {r.verdict}
              </li>
            ))}
          </ul>
        </details>
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer py-2">
            研究边界与未完成验证
          </summary>
          <ul className="list-inside list-disc space-y-2 text-ink-2">
            {study?.blockers?.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
          <a
            href="/api/perp/research?coin=BTC"
            className="mt-3 inline-block text-accent"
          >
            打开完整机器可读研究报告
          </a>
        </details>
      </section>
      {data && (
        <details className={box}>
          <summary className="cursor-pointer text-sm">
            数据健康、来源及算法版本
          </summary>
          <p className="mt-3 text-sm text-ink-2">
            {data.availability}。算法 {data.version}
            。数据缺失不代表数值为零。最新接口可能落后于真实行情。
          </p>
          <p className="mt-2 text-sm text-ink-2">
            状态来源：{ENGINE_FROM[data.engine.from]}
            {data.engine.pendingRevision && "（之后有数据修订，后台会重算）"}；
            {data.live
              ? `这个小时当时的实时判断（${time(data.live.decidedAt)} 记录）为「${LABELS[data.live.primary]}」${data.live.same ? "，和现在显示的一致" : "，之后数据补齐后的判断和它不同，以上方为准、两者都保留"}`
              : "这个小时没有当时的实时判断记录（当时后台没有按时运行，或时点早于开始记录），上方是按现有数据重算的结果"}
            ；状态表{" "}
            {data.engine.freshness.rows} 行，最新时点{" "}
            {time(data.engine.freshness.latestAsOf)}，落后{" "}
            {data.engine.freshness.behindHours == null
              ? "未知"
              : data.engine.freshness.behindHours + " 小时"}
            。
          </p>
          <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs text-ink-3">
            {JSON.stringify(data.dataHealth, null, 2)}
          </pre>
        </details>
      )}
    </div>
  );
}
