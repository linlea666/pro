"use client";
import { useCallback, useEffect, useState } from "react";
import type { Dashboard, SeriesPoint } from "@/lib/pmi/page";
import type { Account } from "@/lib/pmi/types";
import { LABELS } from "@/lib/pmi/rules";
import { LinkedChart } from "./LinkedChart";
const num = (n: number | null | undefined, d = 2) =>
  n == null || !Number.isFinite(n)
    ? "暂无"
    : n.toLocaleString("zh-CN", {
        maximumFractionDigits: d,
        minimumFractionDigits: d,
      });
const pct = (n: number | null | undefined, d = 1) =>
  n == null ? "暂无" : num(n * 100, d) + "%";
const time = (t: number | null | undefined) =>
  t == null
    ? "未知"
    : new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const box = "rounded-2xl border border-line bg-panel p-4 sm:p-5";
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
  pro,
}: {
  title: string;
  value: Account;
  position?: boolean;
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
      <p className="mt-2 text-sm text-ink-2">
        24h {num(value.change24)} 个百分点 · 7天 {num(value.change168)} 个百分点
      </p>
      <p className="mt-2 text-sm text-ink-2">
        {value.rank.value == null
          ? "历史不足，暂不判断是否极端"
          : `历史第 ${num(value.rank.value * 100, 1)} 百分位`}
      </p>
      <p className="mt-3 text-xs leading-5 text-ink-3">
        {position
          ? "这是仓位规模，不是账户人数。"
          : "这是账户数量，不是资金金额，不能直接视为散户。"}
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
  horizon: number;
  split: string;
  stats: {
    n: number;
    netN: number;
    mean: number | null;
    ci95: number[] | null;
    maeMean: number | null;
    mfeMean: number | null;
  };
  q: number | null;
  verdict: string;
  controls: Record<
    string,
    { n: number; edge: number | null; ci95: number[] | null }
  >;
}
interface Study {
  verdict: string;
  rows: StudyRow[];
  blockers: string[];
  version: string;
}
export function PerpView() {
  const [data, setData] = useState<Dashboard | null>(null),
    [points, setPoints] = useState<SeriesPoint[]>([]),
    [study, setStudy] = useState<Study | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [pro, setPro] = useState(false),
    [asOf, setAsOf] = useState<number | null>(null),
    [date, setDate] = useState("2026-08-19T12:15"),
    [days, setDays] = useState(7);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError("");
      const q = `coin=BTC&tf=1h&days=${days}${asOf == null ? "" : `&asOf=${asOf}`}`;
      try {
        const res = await Promise.all([
          fetch("/api/perp/dashboard?" + q, { signal }),
          fetch("/api/perp/series?" + q, { signal }),
          fetch("/api/perp/research?coin=BTC", { signal }),
        ]);
        if (res.some((r) => !r.ok))
          throw new Error("请求失败或请求过于频繁，请稍后重试。");
        const [d, s, r] = await Promise.all(res.map((x) => x.json()));
        setData(d);
        setPoints(s.points);
        setStudy(r);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setError((e as Error).message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [asOf, days],
  );
  useEffect(() => {
    setData(null);
    setPoints([]);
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
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium tracking-widest text-accent">
            BTC · PERPETUAL MARKET INTELLIGENCE
          </p>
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
      {loading && !data && (
        <p role="status" className={box}>
          正在读取 BTC 独立历史数据并核查证据…
        </p>
      )}
      {f && s && data && (
        <>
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
              </div>
              <div>
                <p className="text-xs text-ink-3">
                  最后已确认收盘 · 非即时价格
                </p>
                <p className="mt-1 text-2xl tabular-nums">
                  {num(f.price)} <span className="text-sm">USDT</span>
                </p>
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
                pro={pro}
              />
              <AccountCard
                title="大户账户偏向"
                value={f.accounts.topAccount}
                pro={pro}
              />
              <AccountCard
                title="大户持仓规模"
                value={f.accounts.topPosition}
                position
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
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">仓位在增加，还是退出</h2>
            <div className="grid gap-4 md:grid-cols-2">
              <article className={box}>
                <h3 className="font-medium">未平仓数量 OI</h3>
                <p className="mt-3 text-2xl">{num(f.oi.value, 0)} BTC</p>
                <p className="mt-2 text-sm">
                  24小时前 {num(f.oi.before24, 0)} BTC → 当前；24h{" "}
                  {pct(f.oi.change24, 2)} · 4h {pct(f.oi.change4, 2)}
                </p>
                <p className="mt-3 text-sm text-ink-2">
                  每份合约都有多空对手方。数量增加无法识别新增多单或空单，也不表示实际杠杆倍数。
                </p>
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer">来源与公式</summary>
                  <p>
                    Binance BTCUSDT · {time(f.oi.at)}；变化 = 当前基础币 OI /
                    过去 OI − 1。过去90天变化分位 {pct(f.oi.rank.value)}，
                    {f.oi.rank.n} 个样本。缺锚点返回暂无。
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
                </p>
                <p className="mt-3 text-sm text-ink-2">
                  1万 U 名义仓位每次约{" "}
                  {num(f.funding ? Math.abs(f.funding.cost) : null)}{" "}
                  U；若费率和周期不变，每天约{" "}
                  {num(
                    f.funding?.daily == null ? null : Math.abs(f.funding.daily),
                  )}{" "}
                  U。不是固定保证金成本，也不是未来实际账单。
                </p>
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer">来源与公式</summary>
                  <p>
                    Binance · {time(f.funding?.t)}
                    ；单次名义价值×费率；8h归一为费率×8/实际周期。周期未知不归一。历史分位{" "}
                    {pct(f.funding?.rank.value)}。正费率可能只是正常基准。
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
              双向证据，不是完成进度，也不要求全部通过。多头账户超过80%时仍可能反转。
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              {[
                [
                  "下方观察",
                  f.sweepLow,
                  f.breakUp,
                  s.spotFlow === "unknown" ? null : s.spotFlow === "strongBuy",
                ],
                [
                  "上方观察",
                  f.sweepHigh,
                  f.breakDown,
                  s.spotFlow === "unknown" ? null : s.spotFlow === "strongSell",
                ],
              ].map(([title, sweep, breakout, spot]) => (
                <div key={String(title)} className="rounded-xl bg-panel-2 p-4">
                  <h3 className="font-medium">{String(title)}</h3>
                  <ul className="mt-2 space-y-2 text-sm text-ink-2">
                    {[
                      ["独立7日扫低/扫高收回", sweep],
                      ["两根小时收盘维持24h突破", breakout],
                      ["现货强成交支持", spot],
                    ].map(([label, value]) => (
                      <li key={String(label)}>
                        {String(label)}：
                        {value == null ? "未知" : value ? "支持" : "未满足"}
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
          输入 UTC
          时间。只显示该时点可用的数据；历史发布时间为估算，候选案例不构成无偏验证。
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const t = Date.parse(date + "Z") / 1000;
            if (!Number.isFinite(t) || t > Date.now() / 1000) {
              setError("请选择有效的过去 UTC 时间");
              return;
            }
            setAsOf(t);
          }}
          className="mt-4 flex flex-wrap items-end gap-3"
        >
          <label className="min-w-0 text-sm">
            历史时点（UTC）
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
          {["2026-08-19", "2026-09-23", "2026-11-01", "2026-12-02"].map(
            (day) => (
              <button
                key={day}
                onClick={() => {
                  setDate(day + "T12:15");
                  setAsOf(Date.parse(day + "T12:15:00Z") / 1000);
                }}
                className="rounded-lg border border-line px-3 py-2 text-xs"
              >
                {day} 待核实案例
              </button>
            ),
          )}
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
        <LinkedChart points={points} />
      </section>
      <section className={box}>
        <h2 className="text-lg font-semibold">历史研究 · 不以案例证明预测力</h2>
        <p className="mt-3 leading-7">
          {study?.verdict ?? "独立研究报告待生成"}
        </p>
        <p className="mt-2 text-sm text-ink-2">
          样本收益扣除预注册成本；按不重叠事件统计。下面是最终回顾性测试，仍需前瞻验证；CI为均值区间，不是单次行情范围。
        </p>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {(study?.rows ?? [])
            .filter(
              (r) =>
                r.split === "retrospective" &&
                r.horizon === 24 &&
                (s?.tags.includes(r.id as never) || r.id === "share-0.8"),
            )
            .slice(0, 6)
            .map((r) => (
              <article key={r.id} className="rounded-xl bg-panel-2 p-4 text-sm">
                <h3>
                  {r.family} · {r.id} · 24小时
                </h3>
                <p className="mt-2">
                  事件 {r.stats.n}，净收益可用 {r.stats.netN}；平均{" "}
                  {pct(r.stats.mean, 3)}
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
                </p>
                <p>
                  MAE {pct(r.stats.maeMean)} · MFE {pct(r.stats.mfeMean)}
                </p>
                <p className="mt-2 text-warn">{r.verdict}</p>
              </article>
            ))}
        </div>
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
          <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs text-ink-3">
            {JSON.stringify(data.dataHealth, null, 2)}
          </pre>
        </details>
      )}
    </div>
  );
}
